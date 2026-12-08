// Next.js App Router 用の問い合わせAPI
// - ランタイム: Node.js（Edge不可：nodemailer使用のため）
// - 送信: AWS SES (SMTP) 経由
// - 軽量レート制限 & 簡易バリデーション & Turnstile対応

import { NextRequest, NextResponse } from "next/server";
import nodemailer from "nodemailer";
import { readFile } from "fs/promises";

export const runtime = "nodejs"; // nodemailerを使うためEdgeは不可
export const dynamic = "force-dynamic"; // 念のためキャッシュ無効

// --- レート制限（超簡易・インメモリ / 1分5回/IP） ---
const limiter = new Map<string, { count: number; ts: number }>();
const WINDOW_MS = 60000;
const MAX_REQ = 5;

const TURNSTILE_SECRET = process.env.TURNSTILE_SECRET;

const readSecret = async (path: string | undefined): Promise<string> => {
  if (!path) return "";
  try {
    return (await readFile(path, "utf8")).trim();
  } catch {
    return "";
  }
};

const rateLimit = (ip: string): boolean => {
  const now = Date.now();
  const rec = limiter.get(ip);
  if (!rec || now - rec.ts > WINDOW_MS) {
    limiter.set(ip, { count: 1, ts: now });
    return true;
  }
  if (rec.count >= MAX_REQ) {
    return false;
  }
  rec.count++;
  return true;
};

// Nodemailer に渡す宛先は表示名やアドレス一覧を含まない単一アドレスに限定する。
const isEmail = (s: string): boolean => {
  if (s.length > 254 || /\s/.test(s)) return false;
  const [local, domain, extra] = s.split("@");
  if (!local || !domain || extra !== undefined || local.length > 64) return false;

  const atom = /^[A-Za-z0-9!#$%&'*+\/=?^_`{|}~-]+$/;
  const label = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
  const labels = domain.split(".");
  return local.split(".").every((part) => atom.test(part)) &&
    labels.length >= 2 && labels.every((part) => label.test(part));
};

const sanitize = (s: string): string => {
  return String(s ?? "")
    .toString()
    .trim();
};

const getClientIp = (req: NextRequest): string => {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd && fwd.length) return fwd.split(",")[0].trim();

  return (
    req.headers.get("x-real-ip") ??
    req.headers.get("cf-connecting-ip") ??
    req.headers.get("fastly-client-ip") ??
    req.headers.get("fly-client-ip") ??
    req.headers.get("true-client-ip") ??
    req.headers.get("x-client-ip") ??
    req.headers.get("x-cluster-client-ip") ??
    (process.env.NODE_ENV === "development" ? "127.0.0.1" : "unknown")
  );
};

export async function POST(req: NextRequest) {
  try {
    const ip = getClientIp(req) || "unknown";

    if (!rateLimit(ip)) {
      return NextResponse.json(
        { ok: false, type: "quota-limit", error: "Too many requests" },
        { status: 429 },
      );
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json(
        { ok: false, type: "invalid-request", error: "Invalid payload" },
        { status: 400 },
      );
    }
    const organization = sanitize(body.organization || "");
    const name = sanitize(body.name);
    const email = typeof body.email === "string" ? body.email.trim() : "";
    const message = sanitize(body.message);
    const website = sanitize(body.website || ""); // ハニーポット
    const token = body.token ? String(body.token) : "";

    // ハニーポット：埋まってたら拒否
    if (website) {
      return NextResponse.json(
        { ok: false, type: "invalid-request", error: "Invalid payload" },
        { status: 400 },
      );
    }

    // 必須チェック & 形式(email)チェック
    if (!name || !email || !message || !isEmail(email)) {
      return NextResponse.json(
        { ok: false, type: "invalid-request", error: "Invalid payload" },
        { status: 400 },
      );
    }

    if (!token) {
      return NextResponse.json(
        { ok: false, type: "robot", error: "captcha token missing" },
        { status: 400 },
      );
    }

    // Cloudflare Turnstile 検証
    const verifyRes = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        body: JSON.stringify({
          secret: TURNSTILE_SECRET,
          response: token,
        }),
        headers: { "Content-Type": "application/json" },
      },
    );

    const outcome = await verifyRes.json();
    if (!verifyRes.ok || outcome?.success !== true) {
      return NextResponse.json(
        {
          ok: false,
          type: "robot",
          error: "Could not verify captcha token.",
        },
        { status: 502 },
      );
    }

    // --- メール送信（nodemailer + SES SMTP） ---
    const requiredEnv = [
      "SMTP_HOST",
      "SMTP_PORT",
      "MAIL_FROM",
      "MAIL_TO",
    ] as const;
    for (const k of requiredEnv) {
      if (!process.env[k]) {
        console.error(`[contact] Missing required setting: ${k}`);
        return NextResponse.json(
          {
            ok: false,
            type: "server",
            error: "Contact service is unavailable.",
          },
          { status: 500 },
        );
      }
    }

    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST!,
      port: Number(process.env.SMTP_PORT || 587),
      secure: Number(process.env.SMTP_PORT || 587) === 465, // 465ならtrue
      auth: {
        user:
          process.env.SMTP_USER ??
          (await readSecret(process.env.SMTP_USER_PATH)),
        pass:
          process.env.SMTP_PASS ??
          (await readSecret(process.env.SMTP_PASS_PATH)),
      },
    });

    // 1通目：送信者（ユーザー）へ自動返信
    try {
      await transporter.sendMail({
        from: process.env.MAIL_FROM!, // ← あなたのドメイン
        to: { name: "", address: email },
        replyTo: process.env.MAIL_TO!, // 返信先はあなた側に
        headers: {
          "Auto-Submitted": "auto-replied",
          "X-Auto-Response-Suppress": "All",
        },
        subject: "【自動返信】お問い合わせを受け付けました",
        // 宛先は確認されていないため、フォームの入力内容を転送しない。
        text: `ayebee.jp のお問い合わせフォームから送信を受け付けました。

この送信にお心当たりがない場合は、本メールを破棄してください。
※本メールは自動送信です。`,
      });
    } catch {
      // SMTP の応答や送信先を公開レスポンスやログに含めない。
      console.error("[contact] Could not send the automatic acknowledgement.");
      return NextResponse.json(
        {
          ok: false,
          type: "auto-response-email",
          error: "Auto response email did not reach.",
        },
        { status: 400 },
      );
    }

    // 2通目：管理者へ通知(1通目の送信に失敗した場合はここまで来ない)
    const info = await transporter.sendMail({
      from: process.env.MAIL_FROM!,
      to: process.env.MAIL_TO!,
      replyTo: { name, address: email },
      subject: `【ayebee.jpの問い合わせ】${name}${organization ? ` / ${organization}` : ""}`,
      text: `
以下の通り問い合わせがありました。

IPアドレス: ${ip}
組織名: ${organization || "（未入力）"}
お名前: ${name}
メール: ${email}

メッセージ:
${message}
`,
    });

    return NextResponse.json({ ok: true, id: info.messageId });
  } catch {
    console.error("[contact] Could not process the inquiry.");
    return NextResponse.json(
      {
        ok: false,
        type: "inquiry-email",
        error: "Failed to accept your inquiry email.",
      },
      { status: 500 },
    );
  }
}

export async function GET() {
  return NextResponse.json({ ok: true, method: "GET" });
}

export async function OPTIONS() {
  // CORSが必要な場合にここで許可ヘッダを返す（今回は同一オリジン想定なので最小）
  return NextResponse.json({ ok: true });
}
