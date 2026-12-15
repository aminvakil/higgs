import { connect, sessionDir } from "./cdp.js";

const cdp = await connect(sessionDir());
try {
  await cdp.send("Browser.close");
} finally {
  cdp.close();
}
