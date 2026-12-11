import { assertEquals, assertStringIncludes } from "@std/assert";
import { address, htmlToText, parseMail } from "./mime.ts";

const enc = (s: string) => new TextEncoder().encode(s);

Deno.test("mime: nagłówki encoded-word i quoted-printable", () => {
  const parsed = parseMail(enc([
    "From: =?UTF-8?B?UGF3ZcWC?= <Pawel@Example.com>",
    "Subject: =?utf-8?Q?Og=C5=82oszenie_parafialne?=",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: quoted-printable",
    "",
    "Zbi=C3=B3rka w niedziel=C4=99=",
    " o 10.",
  ].join("\r\n")));
  assertEquals(parsed.headers.get("subject"), "Ogłoszenie parafialne");
  assertEquals(address(parsed.headers.get("from")!), "pawel@example.com");
  assertStringIncludes(parsed.text, "Zbiórka w niedzielę o 10.");
});

Deno.test("mime: multipart z base64, HTML jako zapas i nazwy załączników (RFC 2231)", () => {
  const b64 = btoa(
    String.fromCharCode(...enc("<p>Cześć&nbsp;<b>wszystkim</b></p>")),
  );
  const parsed = parseMail(enc([
    "Subject: x",
    'Content-Type: multipart/mixed; boundary="b1"',
    "",
    "--b1",
    "Content-Type: text/html; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    b64,
    "--b1",
    "Content-Type: application/pdf",
    "Content-Disposition: attachment; filename*=UTF-8''plan%20zaj%C4%99%C4%87.pdf",
    "",
    "AAAA",
    "--b1--",
  ].join("\r\n")));
  assertStringIncludes(parsed.text, "Cześć wszystkim");
  assertEquals(parsed.attachments, ["plan zajęć.pdf"]);
});

Deno.test("mime: złe encje i ucięte base64 nie rzucają, dają tyle tekstu, ile się da", () => {
  assertEquals(
    htmlToText("a &#99999999; b &#xD800; &#x142;"),
    "a &#99999999; b &#xD800; ł",
  );
  const raw = [
    "Content-Type: text/plain; charset=latin1",
    "Content-Transfer-Encoding: base64",
    "",
    btoa("abcdefghij").slice(0, 9),
  ].join("\r\n");
  const mail = parseMail(new TextEncoder().encode(raw));
  assertEquals(mail.text, "abcdef");
});
