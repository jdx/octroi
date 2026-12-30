// Runs when the job ends, also after a failure. The token would expire by itself, so a problem here is only a warning.
const token = process.env.STATE_token;

if (token) {
  try {
    const response = await fetch(`${process.env.GITHUB_API_URL}/installation/token`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}`, "user-agent": "octroi" },
      signal: AbortSignal.timeout(30_000),
    });
    // 401 means that the token no longer works, for example because the job took more than an hour.
    if (!response.ok && response.status !== 401) throw new Error(`status ${response.status}`);
    console.log("The token is revoked.");
  } catch (error) {
    console.log(
      `::warning::The token could not be revoked and works until it expires: ${error instanceof Error ? error.message : error}`,
    );
  }
}
