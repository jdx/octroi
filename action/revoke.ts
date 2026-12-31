import { setTimeout as sleep } from "node:timers/promises";

const ATTEMPTS = 3;

/** Ends a token early. Throws when GitHub might still accept it. */
export async function revoke(token: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await revokeOnce(token);
    } catch (error) {
      if (attempt === ATTEMPTS) throw error;
      await sleep(attempt * 1000);
    }
  }
}

async function revokeOnce(token: string): Promise<void> {
  const response = await fetch(`${process.env.GITHUB_API_URL}/installation/token`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}`, "user-agent": "octroi" },
    signal: AbortSignal.timeout(15_000),
  });
  // 401 means that the token no longer works, because it is over an hour old or an earlier try did revoke it.
  if (!response.ok && response.status !== 401) throw new Error(`status ${response.status}`);
}
