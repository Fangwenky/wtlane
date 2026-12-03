import { type Registry, updateRegistry } from "../../src/core/index.js";

interface WorkerArgs {
  stateDir: string;
  workerId: number;
  iterations: number;
}

function parseArgs(argv: string[]): WorkerArgs {
  const [stateDir, workerIdRaw, iterationsRaw] = argv;
  if (!stateDir || !workerIdRaw || !iterationsRaw) {
    throw new Error("Usage: registry-worker <stateDir> <workerId> <iterations>");
  }
  return {
    stateDir,
    workerId: Number.parseInt(workerIdRaw, 10),
    iterations: Number.parseInt(iterationsRaw, 10),
  };
}

async function main(): Promise<void> {
  const { stateDir, workerId, iterations } = parseArgs(process.argv.slice(2));
  const workspaceId = `ws-worker-${workerId}`;
  const sharedId = "ws-shared-coordinator";

  for (let iter = 1; iter <= iterations; iter += 1) {
    await updateRegistry(
      (current): Registry => {
        const now = new Date().toISOString();
        const existingShared = current.workspaces[sharedId];
        const sharedPorts: Record<string, number> = {
          ...(existingShared?.ports ?? {}),
          [`w${workerId}_i${iter}`]: 15000 + workerId * 100 + iter,
        };

        const workspaces: Registry["workspaces"] = {
          ...current.workspaces,
          [workspaceId]: {
            workspace_id: workspaceId,
            repo_common_dir: "/tmp/repo/.git",
            worktree_path: `/tmp/repo-wt-${workerId}`,
            slug: `worker-${workerId}`,
            slot: iter,
            ports: {
              web: 14000 + workerId * 10,
              api: 14001 + workerId * 10,
            },
            resources: {
              db: {
                driver: "postgres",
                name: `wtlane_worker_${workerId}_iter_${iter}`,
                mode: "database",
                env_key: "DATABASE_URL",
                created_at: now,
              },
            },
            routes: {
              web: {
                service: "web",
                host: `worker-${workerId}.localhost`,
                path: "/",
                port: 14000 + workerId * 10,
                proxy_mode: "builtin",
              },
            },
            updated_at: now,
          },
          [sharedId]: {
            workspace_id: sharedId,
            repo_common_dir: "/tmp/repo/.git",
            worktree_path: "/tmp/repo-shared",
            slug: "shared",
            slot: (existingShared?.slot ?? 0) + 1,
            ports: sharedPorts,
            resources: {},
            routes: {},
            updated_at: now,
          },
        };

        return {
          ...current,
          updated_at: now,
          workspaces,
        };
      },
      {
        stateDir,
        lock: {
          timeoutMs: 20_000,
          retryIntervalMs: 10,
          staleMs: 30_000,
        },
      },
    );
  }
}

await main();
