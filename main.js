import { run } from "./upload.js";

run().catch((error) => {
  // Workflow commands end at a line break, so encode them to keep the whole message.
  const message = String(error?.message ?? error)
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");

  console.log(`::error::${message}`);
  process.exitCode = 1;
});