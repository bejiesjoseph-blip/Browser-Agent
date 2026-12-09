
import { execFile } from "node:child_process";

const browserPath =
  `${process.env.APPDATA}\\npm\\node_modules\\agent-browser\\bin\\agent-browser-win32-x64.exe`;

function runBrowser(args) {
  return new Promise((resolve, reject) => {
    execFile(
      browserPath,
      args,
      {
        timeout: 30000,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(stderr || error.message));
          return;
        }

        resolve(stdout.trim());
      }
    );
  });
}

async function main() {
  try {
    console.log("Opening website...");

    const openResult = await runBrowser([
      "open",
      "https://example.com"
    ]);

    console.log("Website opened!");
    console.log(openResult);

    console.log("\nReading webpage...");

    const pageContent = await runBrowser([
      "snapshot"
    ]);

    console.log("\nPage content:");
    console.log(pageContent);

  } catch (error) {
    console.error("Browser error:", error.message);
  }
}

main();
