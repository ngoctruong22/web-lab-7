import { createServer } from 'node:http';
import { AuditJournal } from './audit/journal.js';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { WebRtcSessionManager } from './webrtc/session-manager.js';
import { loadAiConfig } from './ai/config.js';
import { createAiModule } from './ai/index.js';

const config = loadConfig();
const auditJournal = await AuditJournal.open(config.auditJournalPath);
const realtimeSessions = new WebRtcSessionManager({ config, auditJournal });

// Lab 7: RAG over the Telegram chat, the assistant with its student tools, the animation playground.
const aiConfig = loadAiConfig();
const ai = aiConfig.enabled
	? await createAiModule({ config: aiConfig, javaApiUrl: config.javaApiUrl, javaApiTimeoutMs: config.javaApiTimeoutMs })
	: undefined;

const server = createServer(
	{ maxHeaderSize: 16 * 1_024 },
	createApp({ config, auditJournal, realtimeSessions, aiRoutes: ai?.routes }),
);
ai?.attach(server); // progress socket (/ws/rag) and voice socket (/ws/voice)
server.headersTimeout = config.headersTimeoutMs;
server.requestTimeout = config.requestTimeoutMs;
server.keepAliveTimeout = 5_000;

server.on('error', (error) => {
	console.error(`HTTP server error: ${error.message}`);
	process.exitCode = 1;
	realtimeSessions.closeAll();
	ai?.shutdown().catch((shutdownError) => console.error(`AI module shutdown error: ${shutdownError.message}`));
	auditJournal.close().catch((closeError) => {
		console.error(`Audit journal shutdown error: ${closeError.message}`);
		process.exitCode = 1;
	});
});

server.listen(config.port, config.host, () => {
	console.log(`Node backend listening on ${config.host}:${config.port}`);
});

let isShuttingDown = false;
function shutdown(signal) {
	if (isShuttingDown) return;
	isShuttingDown = true;
	console.log(`Received ${signal}; closing the HTTP server`);
	realtimeSessions.closeAll();
	ai?.shutdown().catch((shutdownError) => {
		console.error(`AI module shutdown error: ${shutdownError.message}`);
		process.exitCode = 1;
	});

	const forceCloseTimer = setTimeout(() => server.closeAllConnections(), 5_000);
	forceCloseTimer.unref();
	server.close(async (error) => {
		clearTimeout(forceCloseTimer);
		if (error) {
			console.error(`HTTP server shutdown error: ${error.message}`);
			process.exitCode = 1;
		}
		try {
			await auditJournal.close();
		} catch (closeError) {
			console.error(`Audit journal shutdown error: ${closeError.message}`);
			process.exitCode = 1;
		}
	});
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
