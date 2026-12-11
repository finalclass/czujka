/** Proste parsowanie maila (RFC 5322 + MIME) do pól, tekstu i nazw załączników. */

export interface ParsedMail {
  headers: Map<string, string>;
  text: string;
  attachments: string[];
  /** Tekst ucięty do limitu. */
  truncated: boolean;
}

interface Part {
  headers: Map<string, string>;
  body: string; // „binarny” string: jeden znak = jeden bajt
}

const MAX_TEXT = 100_000;
const MAX_DEPTH = 8;

export function parseMail(bytes: Uint8Array): ParsedMail {
  const root = splitPart(latin1(bytes));
  const plain: string[] = [];
  const html: string[] = [];
  const attachments: string[] = [];
  walk(root, 0, plain, html, attachments);
  const text = plain.length ? plain.join("\n\n") : htmlToText(html.join("\n"));
  return {
    headers: root.headers,
    text: text.slice(0, MAX_TEXT),
    attachments,
    truncated: text.length > MAX_TEXT,
  };
}

/** Adres e-mail z nagłówka From/To, małymi literami. */
export function address(value: string): string {
  const angle = /<([^>]+)>/.exec(value)?.[1] ?? value;
  return /[^\s<>"@]+@[^\s<>"@]+/.exec(angle)?.[0].toLowerCase() ?? "";
}

function walk(
  part: Part,
  depth: number,
  plain: string[],
  html: string[],
  attachments: string[],
): void {
  const type = param(part.headers.get("content-type") ?? "text/plain", "");
  const mediaType = type.toLowerCase();
  const name = filename(part.headers);
  const disposition = (part.headers.get("content-disposition") ?? "")
    .toLowerCase();
  if (mediaType.startsWith("multipart/") && depth < MAX_DEPTH) {
    const boundary = param(part.headers.get("content-type") ?? "", "boundary");
    if (!boundary) return;
    for (const child of splitMultipart(part.body, boundary)) {
      walk(splitPart(child), depth + 1, plain, html, attachments);
    }
    return;
  }
  if (name || disposition.startsWith("attachment")) {
    attachments.push(name || "(bez nazwy)");
    return;
  }
  if (mediaType === "message/rfc822" && depth < MAX_DEPTH) {
    walk(splitPart(part.body), depth + 1, plain, html, attachments);
    return;
  }
  if (mediaType !== "text/plain" && mediaType !== "text/html") return;
  const charset = param(part.headers.get("content-type") ?? "", "charset");
  const text = decodeCharset(
    transferDecode(part.body, part.headers.get("content-transfer-encoding")),
    charset,
  );
  (mediaType === "text/html" ? html : plain).push(text);
}

function splitPart(raw: string): Part {
  const sep = /\r?\n\r?\n/.exec(raw);
  const head = sep ? raw.slice(0, sep.index) : raw;
  const body = sep ? raw.slice(sep.index + sep[0].length) : "";
  const headers = new Map<string, string>();
  const unfolded = head.replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    if (headers.has(key)) continue;
    const value = decodeCharset(
      latin1Bytes(line.slice(colon + 1).trim()),
      "utf-8",
    );
    headers.set(key, decodeWords(value));
  }
  return { headers, body };
}

function splitMultipart(body: string, boundary: string): string[] {
  const parts: string[] = [];
  const lines = body.split(/\r?\n/);
  let current: string[] | null = null;
  for (const line of lines) {
    if (line.startsWith(`--${boundary}`)) {
      if (current) parts.push(current.join("\r\n"));
      if (line.startsWith(`--${boundary}--`)) return parts;
      current = [];
    } else if (current) current.push(line);
  }
  if (current) parts.push(current.join("\r\n"));
  return parts;
}

/** Wartość nagłówka bez parametrów (gdy `name` puste) albo parametr `name`. */
function param(header: string, name: string): string {
  const [value, ...rest] = header.split(";");
  if (!name) return value.trim();
  const params = rest.join(";");
  const extended = new RegExp(`(?:^|;)\\s*${name}\\*0?\\*?=([^;]*)`, "i")
    .exec(params);
  if (extended) {
    const raw = extended[1].trim().replace(/^"|"$/g, "");
    const m = /^([^']*)'[^']*'(.*)$/.exec(raw);
    if (m) {
      try {
        return decodeCharset(
          latin1Bytes(
            m[2].replace(
              /%([0-9A-Fa-f]{2})/g,
              (_, hex) => String.fromCharCode(parseInt(hex, 16)),
            ),
          ),
          m[1] || "utf-8",
        );
      } catch {
        return m[2];
      }
    }
    return raw;
  }
  const plain = new RegExp(`(?:^|;)\\s*${name}=("([^"]*)"|[^;]*)`, "i")
    .exec(params);
  return (plain?.[2] ?? plain?.[1] ?? "").trim();
}

function filename(headers: Map<string, string>): string {
  return param(headers.get("content-disposition") ?? "", "filename") ||
    param(headers.get("content-type") ?? "", "name");
}

function transferDecode(body: string, encoding = ""): Uint8Array {
  const enc = encoding.trim().toLowerCase();
  if (enc === "base64") {
    try {
      return latin1Bytes(atob(base64Tolerant(body)));
    } catch {
      return new Uint8Array();
    }
  }
  if (enc === "quoted-printable") {
    return latin1Bytes(
      body.replace(/=\r?\n/g, "").replace(
        /=([0-9A-Fa-f]{2})/g,
        (_, hex) => String.fromCharCode(parseInt(hex, 16)),
      ),
    );
  }
  return latin1Bytes(body);
}

/** Słowa zakodowane RFC 2047: =?charset?B|Q?...?= */
export function decodeWords(value: string): string {
  return value.replace(/\?=\s+=\?/g, "?==?").replace(
    /=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g,
    (_all, charset: string, enc: string, data: string) => {
      try {
        const bytes = enc.toUpperCase() === "B"
          ? latin1Bytes(atob(data))
          : latin1Bytes(
            data.replace(/_/g, " ").replace(
              /=([0-9A-Fa-f]{2})/g,
              (_, hex) => String.fromCharCode(parseInt(hex, 16)),
            ),
          );
        return decodeCharset(bytes, charset);
      } catch {
        return data;
      }
    },
  );
}

function decodeCharset(bytes: Uint8Array, charset: string): string {
  try {
    return new TextDecoder(charset.trim() || "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (all, n: string) => {
      const code = n[0].toLowerCase() === "x"
        ? parseInt(n.slice(1), 16)
        : Number(n);
      const valid = code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
      return valid ? String.fromCodePoint(code) : all;
    })
    .replace(/&amp;/gi, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
}

/** Base64 z uciętego maila: dekoduje tyle pełnych znaków, ile się da. */
export function base64Tolerant(body: string): string {
  const clean = body.replace(/[^A-Za-z0-9+/]/g, "");
  const usable = clean.slice(
    0,
    clean.length - (clean.length % 4 === 1 ? 1 : 0),
  );
  return usable.padEnd(Math.ceil(usable.length / 4) * 4, "=");
}

function latin1(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return out;
}

function latin1Bytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}
