/** Ends a token early. Throws when GitHub might still accept it. */
export async function revoke(token: string): Promise<void> {
  const response = await fetch(`${process.env.GITHUB_API_URL}/installation/token`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}`, "user-agent": "octroi" },
    signal: AbortSignal.timeout(30_000),
  });
  // 401 means that the token no longer works, for example because the job took more than an hour.
  if (!response.ok && response.status !== 401) throw new Error(`status ${response.status}`);
}
