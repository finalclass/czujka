import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { install, systemdQuote } from "./install.ts";

Deno.test("instaluj: jednostka z wąskimi uprawnieniami, dowiązanie, bez systemctl przy --bez-uruchamiania", async () => {
  const dir = await Deno.makeTempDir();
  const calls: string[][] = [];
  const options = {
    repo: "/opt/czujka",
    unitDir: `${dir}/systemd`,
    binDir: `${dir}/bin`,
    deno: "/opt/deno/bin/deno",
    botsDir: "/home/u/.t3/boty",
    dataDir: "/home/u/.local/share/czujka",
    t3: "/home/u/.local/bin/t3",
    configScript: "/home/u/.agents/skills/config/config.ts",
    endpoints: ["imap.gmail.com:993", "imap.example.com:143"],
    start: false,
    exec: (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      return Promise.resolve();
    },
  };
  const unit = await install(options);
  const text = await Deno.readTextFile(unit);
  assertStringIncludes(
    text,
    "--allow-net=api.typesafe.ai:443,imap.gmail.com:993,imap.example.com:143",
  );
  assertStringIncludes(
    text,
    "--allow-read=/home/u/.t3/boty,/home/u/.local/share/czujka",
  );
  assertStringIncludes(text, "--allow-write=/home/u/.local/share/czujka ");
  assertStringIncludes(
    text,
    "--allow-run=/home/u/.local/bin/t3,/home/u/.agents/skills/config/config.ts",
  );
  assertStringIncludes(text, "--cached-only");
  assertStringIncludes(text, "RestartPreventExitStatus=2");
  assertStringIncludes(text, "Environment=PATH=/opt/deno/bin:");
  assert(!/--allow-(all|ffi|sys)|-A /.test(text));
  assertEquals(
    await Deno.readLink(`${dir}/bin/czujka`),
    "/opt/czujka/bin/czujka",
  );
  assertEquals(calls.map((c) => c[1]), ["cache"]);

  // Ta sama jednostka zapisana już przez --bez-uruchamiania: działający demon
  // i tak musi wstać od nowa.
  await install({ ...options, start: true });
  assertEquals(calls.slice(2).map((c) => c.join(" ")), [
    "systemctl --user daemon-reload",
    "systemctl --user enable czujka.service",
    "systemctl --user restart czujka.service",
  ]);
  // Zmieniona jednostka (nowy serwer): działający demon musi wstać od nowa.
  calls.length = 0;
  await install({
    ...options,
    start: true,
    endpoints: [...options.endpoints, "imap.nowy.example:993"],
  });
  assertEquals(calls.slice(1).map((c) => c.join(" ")), [
    "systemctl --user daemon-reload",
    "systemctl --user enable czujka.service",
    "systemctl --user restart czujka.service",
  ]);
});

Deno.test("instaluj: cytowanie ścieżek dla systemd", () => {
  assertEquals(systemdQuote("/a/b"), "/a/b");
  assertEquals(systemdQuote("/a b/50%"), '"/a b/50%%"');
});
