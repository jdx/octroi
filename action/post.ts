import { revoke } from "./revoke.ts";

// Runs when the job ends, also after a failure. The token would expire by itself, so a problem here is only a warning.
const token = process.env.STATE_token;

if (token) {
  try {
    await revoke(token);
    console.log("The token is revoked.");
  } catch (error) {
    console.log(
      `::warning::The token could not be revoked and works until it expires: ${error instanceof Error ? error.message : error}`,
    );
  }
}
