import app from "./app";
import { logger } from "./lib/logger";
import { startTripLinkStream } from "./services/mta/triplinkStream.js";
import { startTripLinkPoller } from "./services/mta/triplinkPoller.js";
import { startMylePoller } from "./services/mta/mylePoller.js";
import { startMyleSocket } from "./services/mta/myleSocket.js";
import { startRetryQueue } from "./services/mta/retryQueue.js";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

app.listen(port, (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port }, "Server listening");

  // Start TripLink real-time stream via HTTP/2 (primary)
  startTripLinkStream();
  // Polling fallback every 30 s in case the stream drops events
  startTripLinkPoller();
  // MyLe broker — REST polling every 30 s (fallback); async so it awaits DB token load.
  startMylePoller().then(() => {
    // MyLe broker — Socket.IO real-time listener (primary), starts after token is loaded
    startMyleSocket();
  }).catch((err) => logger.error({ err }, "MyLe poller startup error"));
  // Retry queue: re-match trips stuck in pending_match, cancel after max retries
  startRetryQueue();
});
