import { describe, expect, it, vi } from "vitest";
import {
  captureProcessIdentity,
  type ExecFileLike,
  inspectMacOsProcess,
  listMacOsProcessGroupMembers,
  normalizeMacOsLstart,
  type PidGuardOps,
  type ProcessIdentityRecord,
  parseLinuxProcStat,
  parseMacOsPsGroupOutput,
  parseMacOsPsSingleOutput,
  readLinuxBootId,
  stopProcessGroup,
  verifyProcessIdentity,
} from "../../src/core/pid-guard.js";

function makeLinuxStatLine(params: {
  pid: number;
  comm: string;
  state?: string;
  ppid?: number;
  pgrp?: number;
  startTicks: string;
}): string {
  // Fields after `)`: state(3) ppid(4) pgrp(5) session(6) tty(7) tpgid(8) flags(9)
  // minflt(10) cminflt(11) majflt(12) cmajflt(13) utime(14) stime(15) cutime(16)
  // cstime(17) priority(18) nice(19) num_threads(20) itrealvalue(21) starttime(22)
  const fields = [
    params.state ?? "S",
    String(params.ppid ?? 1),
    String(params.pgrp ?? params.pid),
    String(params.pgrp ?? params.pid),
    "0",
    "-1",
    "4194304",
    "100",
    "0",
    "0",
    "0",
    "1",
    "1",
    "0",
    "0",
    "20",
    "0",
    "1",
    "0",
    params.startTicks,
    "12345678",
    "1000",
  ];
  return `${params.pid} (${params.comm}) ${fields.join(" ")}\n`;
}

describe("pid-guard: Linux /proc/<pid>/stat & boot_id parsing", () => {
  it("parses /proc/<pid>/stat accurately when comm contains spaces and nested parentheses", () => {
    const raw = makeLinuxStatLine({
      pid: 4242,
      comm: "node (dev server) (v22)",
      state: "S",
      ppid: 1000,
      pgrp: 4242,
      startTicks: "987654321",
    });

    const parsed = parseLinuxProcStat(raw);
    expect(parsed).toEqual({
      pid: 4242,
      comm: "node (dev server) (v22)",
      state: "S",
      ppid: 1000,
      pgrp: 4242,
      startTicks: "987654321",
      isDead: false,
    });
  });

  it("treats zombie (Z) and dead (X) states as dead", () => {
    const zombie = parseLinuxProcStat(
      makeLinuxStatLine({ pid: 500, comm: "defunct", state: "Z", startTicks: "12345" }),
    );
    const dead = parseLinuxProcStat(
      makeLinuxStatLine({ pid: 501, comm: "exiting", state: "X", startTicks: "12346" }),
    );
    expect(zombie?.isDead).toBe(true);
    expect(dead?.isDead).toBe(true);
  });

  it("reads /proc/sys/kernel/random/boot_id and falls back to /proc/stat btime", async () => {
    const bootId = await readLinuxBootId(async (p) => {
      if (p === "/proc/sys/kernel/random/boot_id") {
        return "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee\n";
      }
      throw new Error("ENOENT");
    });
    expect(bootId).toBe("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");

    const fallback = await readLinuxBootId(async (p) => {
      if (p === "/proc/sys/kernel/random/boot_id") {
        throw new Error("EACCES");
      }
      if (p === "/proc/stat") {
        return "cpu  1 2 3 4\nbtime 1733370000\nprocesses 123\n";
      }
      throw new Error("ENOENT");
    });
    expect(fallback).toBe("btime:1733370000");
  });
});

describe("pid-guard: macOS BSD LC_ALL=C TZ=UTC ps parsing", () => {
  it("parses single-process (-o pgid=,stat=,lstart=,command=) and BSD -axo group outputs with zombie detection", () => {
    const single = parseMacOsPsSingleOutput(
      "  51234 S+   Sat Dec  5 05:52:01 2026 node server.js --port 3000\n",
    );
    expect(single).not.toBeNull();
    expect(single?.pgid).toBe(51234);
    expect(single?.stat).toBe("S+");
    expect(single?.lstartUtc).toBe("Sat Dec 5 05:52:01 2026");
    expect(single?.startedAtMs).toBe(Date.parse("Sat Dec 5 05:52:01 2026 UTC"));
    expect(single?.command).toBe("node server.js --port 3000");
    expect(single?.isDefunct).toBe(false);

    const zombieSingle = parseMacOsPsSingleOutput("  51234 Z+   Sat Dec  5 05:52:01 2026 (node)\n");
    expect(zombieSingle?.stat).toBe("Z+");
    expect(zombieSingle?.isDefunct).toBe(true);

    const group = parseMacOsPsGroupOutput(
      [
        " 51235 51234 S    Sat Dec  5 05:52:02 2026 node child.js",
        " 51236 51234 S+   Sat Dec  5 05:52:03 2026 node grandchild.js",
        " 51237 51234 Z    Sat Dec  5 05:52:04 2026 (zombie-child)",
        " 99001 99001 S    Sat Dec  5 05:52:04 2026 node other-group.js",
      ].join("\n"),
    );
    expect(group).toHaveLength(4);
    expect(group[0]?.pid).toBe(51235);
    expect(group[0]?.pgid).toBe(51234);
    expect(group[1]?.pid).toBe(51236);
    expect(group[2]?.isDefunct).toBe(true);
    expect(normalizeMacOsLstart("Sat Dec  5 05:52:01 2026")?.normalized).toBe(
      "Sat Dec 5 05:52:01 2026",
    );
  });

  it("forces LC_ALL=C and TZ=UTC and uses BSD ps -axo (never GNU -g) with exact PGID & zombie filtering", async () => {
    const calls: Array<{ file: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
    const execFileFn: ExecFileLike = async (file, args, opts) => {
      calls.push({ file, args, env: opts.env });
      if (args.includes("-p")) {
        return {
          stdout: "  61000 S    Sat Dec  5 05:52:01 2026 node app.js\n",
          stderr: "",
        };
      }
      return {
        stdout: [
          " 61001 61000 S    Sat Dec  5 05:52:02 2026 node worker.js",
          " 61002 61000 Z+   Sat Dec  5 05:52:03 2026 (defunct-worker)",
          " 70001 70000 S    Sat Dec  5 05:52:02 2026 node unrelated-group.js",
        ].join("\n"),
        stderr: "",
      };
    };

    const captured = await captureProcessIdentity(
      { pid: 61000, command: "node", args: ["app.js"] },
      { platform: "darwin", execFileFn },
    );

    expect(captured?.platform).toBe("darwin");
    expect(captured?.lstart_utc).toBe("Sat Dec 5 05:52:01 2026");
    expect(calls[0]?.file).toBe("ps");
    expect(calls[0]?.args).toEqual(["-p", "61000", "-o", "pgid=,stat=,lstart=,command="]);
    expect(calls[0]?.env?.LC_ALL).toBe("C");
    expect(calls[0]?.env?.TZ).toBe("UTC");

    const members = await listMacOsProcessGroupMembers(61000, execFileFn);
    expect(calls[1]?.file).toBe("ps");
    expect(calls[1]?.args).toEqual(["-axo", "pid=,pgid=,stat=,lstart=,command="]);
    expect(calls[1]?.args).not.toContain("-g");
    expect(calls[1]?.env?.LC_ALL).toBe("C");
    expect(calls[1]?.env?.TZ).toBe("UTC");
    expect(members).toEqual([
      {
        pid: 61001,
        lstartUtc: "Sat Dec 5 05:52:02 2026",
        startedAtMs: Date.parse("Sat Dec 5 05:52:02 2026 UTC"),
        command: "node worker.js",
      },
    ]);

    // inspectMacOsProcess treats Z / Z+ as defunct
    const zInfo = await inspectMacOsProcess(61002, async () => ({
      stdout: "  61000 Z+   Sat Dec  5 05:52:03 2026 (node)\n",
      stderr: "",
    }));
    expect(zInfo?.isDefunct).toBe(true);
  });
});

describe("pid-guard: 4-tuple verification, grandchild survival & anti-PID-reuse", () => {
  const linuxRecord: ProcessIdentityRecord = {
    pid: 20000,
    pgid: 20000,
    platform: "linux",
    boot_id: "boot-1111",
    start_ticks: "50000",
    command_fingerprint: "node:abcdef123456",
    started_at: "2026-12-05T05:00:00.000Z",
  };

  it("allows signaling -pgid when Linux leader died (ESRCH or Z) but all surviving group members started >= leader", async () => {
    const files: Record<string, string> = {
      "/proc/sys/kernel/random/boot_id": "boot-1111\n",
      "/proc/20000/stat": makeLinuxStatLine({
        pid: 20000,
        comm: "sh",
        state: "Z",
        pgrp: 20000,
        startTicks: "50000",
      }),
      "/proc/20001/stat": makeLinuxStatLine({
        pid: 20001,
        comm: "node",
        state: "S",
        ppid: 20000,
        pgrp: 20000,
        startTicks: "50010",
      }),
      "/proc/20002/stat": makeLinuxStatLine({
        pid: 20002,
        comm: "worker",
        state: "S",
        ppid: 20001,
        pgrp: 20000,
        startTicks: "50025",
      }),
    };

    const ops: PidGuardOps = {
      platform: "linux",
      selfPid: 99999,
      selfPgid: 99999,
      readFileFn: async (p) => {
        const val = files[p];
        if (!val) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return val;
      },
      readdirFn: async () => ["20000", "20001", "20002", "self"],
    };

    const outcome = await verifyProcessIdentity(linuxRecord, ops);
    expect(outcome).toEqual({
      status: "verified_group_only",
      targetPgid: 20000,
      survivingPids: [20001, 20002],
    });
  });

  it("refuses signaling -pgid when any surviving group member started BEFORE the recorded leader", async () => {
    const files: Record<string, string> = {
      "/proc/sys/kernel/random/boot_id": "boot-1111\n",
      "/proc/20001/stat": makeLinuxStatLine({
        pid: 20001,
        comm: "unrelated",
        state: "S",
        ppid: 1,
        pgrp: 20000,
        startTicks: "49999", // Earlier than leader's 50000!
      }),
    };
    const killFn = vi.fn();

    const stopRes = await stopProcessGroup(linuxRecord, {
      stopTimeoutMs: 200,
      pollIntervalMs: 10,
      ops: {
        platform: "linux",
        selfPid: 99999,
        selfPgid: 99999,
        readFileFn: async (p) => {
          const val = files[p];
          if (!val) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          return val;
        },
        readdirFn: async () => ["20001"],
        killFn,
      },
    });

    expect(stopRes.status).toBe("skipped_stale_pid");
    expect(killFn).not.toHaveBeenCalled();
  });

  it("100% refuses to send any signal on simulated PID reuse (start_ticks / boot_id / pgid mismatch)", async () => {
    const killFn = vi.fn();
    const reusedOps: PidGuardOps = {
      platform: "linux",
      selfPid: 99999,
      selfPgid: 99999,
      readFileFn: async (p) => {
        if (p === "/proc/sys/kernel/random/boot_id") return "boot-1111\n";
        if (p === "/proc/20000/stat") {
          return makeLinuxStatLine({
            pid: 20000,
            comm: "unrelated-new-proc",
            state: "S",
            pgrp: 20000,
            startTicks: "99999", // Reused PID with newer starttime!
          });
        }
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      killFn,
    };

    const res = await stopProcessGroup(linuxRecord, { ops: reusedOps });
    expect(res.status).toBe("skipped_stale_pid");
    expect(res.verificationsPerformed).toBe(1);
    expect(killFn).not.toHaveBeenCalled();

    // Also test reboot (boot_id changed)
    const rebootedRes = await stopProcessGroup(linuxRecord, {
      ops: {
        ...reusedOps,
        readFileFn: async (p) => {
          if (p === "/proc/sys/kernel/random/boot_id") return "boot-2222-after-reboot\n";
          return makeLinuxStatLine({ pid: 20000, comm: "node", pgrp: 20000, startTicks: "50000" });
        },
      },
    });
    expect(rebootedRes.status).toBe("skipped_stale_pid");
    expect(killFn).not.toHaveBeenCalled();
  });

  it("protects PID <= 1, PGID <= 1, self PID, and caller's own PGID", async () => {
    const killFn = vi.fn();
    const baseOps: PidGuardOps = {
      platform: "linux",
      selfPid: 7777,
      selfPgid: 7700,
      killFn,
    };

    for (const bad of [
      { ...linuxRecord, pid: 1, pgid: 1 },
      { ...linuxRecord, pid: 0, pgid: 20000 },
      { ...linuxRecord, pid: 7777, pgid: 20000 },
      { ...linuxRecord, pid: 20000, pgid: 7700 },
    ]) {
      const res = await stopProcessGroup(bad, { ops: baseOps });
      expect(res.status).toBe("skipped_stale_pid");
    }
    expect(killFn).not.toHaveBeenCalled();
  });

  it("runs two-phase re-verification state machine: SIGTERM -> poll -> 2nd verify -> SIGKILL", async () => {
    let fakeNow = 1_000;
    let alive = true;
    const signals: Array<{ target: number; signal: string | number }> = [];

    const ops: PidGuardOps = {
      platform: "linux",
      selfPid: 99999,
      selfPgid: 99999,
      nowFn: () => fakeNow,
      sleepFn: async (ms) => {
        fakeNow += ms;
      },
      readFileFn: async (p) => {
        if (p === "/proc/sys/kernel/random/boot_id") return "boot-1111\n";
        if (alive && p === "/proc/20000/stat") {
          return makeLinuxStatLine({
            pid: 20000,
            comm: "stubborn",
            pgrp: 20000,
            startTicks: "50000",
          });
        }
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      readdirFn: async () => (alive ? ["20000"] : []),
      killFn: (target, signal) => {
        signals.push({ target, signal });
        if (signal === "SIGKILL") {
          alive = false;
        }
      },
    };

    const res = await stopProcessGroup(linuxRecord, {
      stopTimeoutMs: 300,
      pollIntervalMs: 100,
      killWaitMs: 100,
      ops,
    });

    expect(res.status).toBe("killed");
    expect(res.signal).toBe("SIGKILL");
    expect(res.verificationsPerformed).toBe(2);
    expect(signals).toEqual([
      { target: -20000, signal: "SIGTERM" },
      { target: -20000, signal: "SIGKILL" },
    ]);
  });

  it("aborts SIGKILL when PID is reused between SIGTERM and SIGKILL verification", async () => {
    let fakeNow = 1_000;
    let ticks = "50000";
    const signals: Array<{ target: number; signal: string | number }> = [];

    const ops: PidGuardOps = {
      platform: "linux",
      selfPid: 99999,
      selfPgid: 99999,
      nowFn: () => fakeNow,
      sleepFn: async (ms) => {
        fakeNow += ms;
      },
      readFileFn: async (p) => {
        if (p === "/proc/sys/kernel/random/boot_id") return "boot-1111\n";
        if (p === "/proc/20000/stat") {
          return makeLinuxStatLine({ pid: 20000, comm: "proc", pgrp: 20000, startTicks: ticks });
        }
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      readdirFn: async () => ["20000"],
      killFn: (target, signal) => {
        signals.push({ target, signal });
        // Immediately simulate OS recycling PID 20000 with a new start_ticks right after SIGTERM.
        if (signal === "SIGTERM") {
          ticks = "88888";
        }
      },
    };

    const res = await stopProcessGroup(linuxRecord, {
      stopTimeoutMs: 300,
      pollIntervalMs: 100,
      ops,
    });

    expect(res.status).toBe("skipped_stale_pid");
    // Only SIGTERM was sent (verified before reuse); SIGKILL was 100% blocked!
    expect(signals).toEqual([{ target: -20000, signal: "SIGTERM" }]);
  });

  it("verifies macOS dead/zombie leader + surviving grandchild timestamps via BSD ps -axo strictly", async () => {
    const macRecord: ProcessIdentityRecord = {
      pid: 41000,
      pgid: 41000,
      platform: "darwin",
      lstart_utc: "Sat Dec 5 05:52:01 2026",
      command_fingerprint: "sh:112233445566",
      started_at: "2026-12-05T05:52:01.000Z",
    };

    // Case 1: leader is zombie (Z+), grandchild started AFTER leader -> safe to signal -41000
    const okOutcome = await verifyProcessIdentity(macRecord, {
      platform: "darwin",
      selfPid: 99999,
      selfPgid: 99999,
      execFileFn: async (_file, args) => {
        if (args.includes("-p")) {
          return { stdout: "  41000 Z+   Sat Dec  5 05:52:01 2026 (sh)\n", stderr: "" };
        }
        return {
          stdout: [
            " 41000 41000 Z+   Sat Dec  5 05:52:01 2026 (sh)",
            " 41005 41000 S    Sat Dec  5 05:52:03 2026 node child.js",
            " 55555 55555 S    Sat Dec  5 05:51:00 2026 unrelated-other-pgid",
          ].join("\n"),
          stderr: "",
        };
      },
    });
    expect(okOutcome).toEqual({
      status: "verified_group_only",
      targetPgid: 41000,
      survivingPids: [41005],
    });

    // Case 2: member in same pgid started BEFORE leader -> rejected as pid_reused
    const badOutcome = await verifyProcessIdentity(macRecord, {
      platform: "darwin",
      selfPid: 99999,
      selfPgid: 99999,
      execFileFn: async (_file, args) => {
        if (args.includes("-p")) {
          throw new Error("no such process");
        }
        return {
          stdout: " 41005 41000 S    Sat Dec  5 05:51:59 2026 unrelated\n",
          stderr: "",
        };
      },
    });
    expect(badOutcome.status).toBe("pid_reused");
  });
});
