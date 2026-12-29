const path = require('path');

// Timezone for local timestamps - reads from user's Control Panel settings
// LOCATION_TIMEZONE is set via Settings > Location in the UI
const TIMEZONE = process.env.LOCATION_TIMEZONE || process.env.ENGINE_TIMEZONE || 'America/Los_Angeles';

// Helper function for local time formatting
const formatLocalTime = (date = new Date()) => {
  return date.toLocaleString('en-US', {
    timeZone: TIMEZONE,
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  });
};

// ============================================
// PATCH console.log/error to add local timestamps
// This ensures ALL log output has timestamps, not just our own code
// ============================================
const originalConsoleLog = console.log;
const originalConsoleError = console.error;
const originalConsoleWarn = console.warn;

console.log = (...args) => {
  const timestamp = `[${formatLocalTime()}]`;
  originalConsoleLog(timestamp, ...args);
};

console.error = (...args) => {
  const timestamp = `[${formatLocalTime()}]`;
  originalConsoleError(timestamp, ...args);
};

console.warn = (...args) => {
  const timestamp = `[${formatLocalTime()}]`;
  originalConsoleWarn(timestamp, ...args);
};

// Identify this server instance clearly (helps when multiple servers are accidentally running)
console.log(`[Startup] PID=${process.pid} CWD=${process.cwd()}`);
console.log(`[Startup] Local time: ${formatLocalTime()} (${TIMEZONE})`);

// ============================================
// CRITICAL: Start keep-alive IMMEDIATELY to prevent premature exit
// This must be BEFORE any async operations
// ============================================
const startTime = Date.now();
let keepAliveCounter = 0;
const KEEP_ALIVE = setInterval(() => {
  keepAliveCounter++;
  // Keep-alive interval - no longer logs uptime (BackendEngine health check handles that)
}, 1000);
KEEP_ALIVE.ref(); // Explicitly keep this interval referenced
console.log('[Startup] Keep-alive interval started');

// Detect Home Assistant add-on environment
const IS_HA_ADDON = !!process.env.SUPERVISOR_TOKEN;
// Use absolute path relative to this file, not working directory
const ENV_PATH = IS_HA_ADDON ? '/data/.env' : path.join(__dirname, '..', '.env');

console.log(`[Startup] ENV_PATH=${ENV_PATH}`);

// ALWAYS log this so we can diagnose addon detection issues
console.log(`[Startup] IS_HA_ADDON=${IS_HA_ADDON}, SUPERVISOR_TOKEN=${process.env.SUPERVISOR_TOKEN ? 'present' : 'missing'}`);

require('dotenv').config({ path: ENV_PATH });

// Debug mode - set VERBOSE_LOGGING=true in .env to enable detailed console output
const DEBUG = process.env.VERBOSE_LOGGING === 'true';
const debug = (...args) => DEBUG && console.log('[DEBUG]', ...args);

// Global error handlers to catch crash causes
process.on('uncaughtException', (err) => {
  console.error('[FATAL] Uncaught Exception:', err);
  // Don't exit - let the server try to continue
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('[FATAL] Unhandled Rejection at:', promise, 'reason:', reason);
  // Don't exit - let the server try to continue  
});

process.on('beforeExit', (code) => {
  console.log('[EXIT] Process beforeExit with code:', code);
  // Prevent exit by scheduling more work
  if (code === 0) {
    console.log('[EXIT] Preventing clean exit - server should stay running');
    setImmediate(() => {});
  }
});

process.on('exit', (code) => {
  console.log('[EXIT] Process exit with code:', code);
  console.log('[EXIT] Stack trace:', new Error().stack);
});

debug('Starting server.js...');
debug('Running as HA add-on:', IS_HA_ADDON);
debug('ENV_PATH:', ENV_PATH);
debug('OPENWEATHERMAP_API_KEY:', process.env.OPENWEATHERMAP_API_KEY ? 'Set' : 'Not set');
debug('HA_TOKEN:', process.env.HA_TOKEN ? 'Loaded' : 'Not set');

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const figlet = require('figlet');
const chalk = require('chalk');
const config = require('./config/env');
const { connectMongoDB } = require('./config/database');
const logger = require('./logging/logger');
const DeviceService = require('./devices/services/deviceService');
const { setupNotifications } = require('./notifications/notificationService');
const { fetchWeatherData, initWeatherHistory, setHistoryPointHandler } = require('./weather/weatherService');
const { fetchForecastData, fetchHourlyRainForecast } = require('./weather/forecastService');
const { normalizeState } = require('./utils/normalizeState');
const { loadManagers, loadRoutes } = require('./devices/pluginLoader');
const deviceManagers = require('./devices/managers/deviceManagers');
const mongoose = require('mongoose');
const fs = require('fs').promises;
const requireLocalOrPin = require('./api/middleware/requireLocalOrPin');
const fetch = globalThis.fetch || require('node-fetch');

debug('Weather imports:', {
  fetchWeatherData: typeof fetchWeatherData,
  fetchForecastData: typeof fetchForecastData
});

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    // Allow all origins in add-on mode since ingress uses dynamic paths
    origin: IS_HA_ADDON ? true : ['http://localhost:3000', 'http://localhost:8080', 'file://', 'http://localhost:5173'],
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-APP-PIN', 'X-Ingress-Path'],
    credentials: true
  },
  maxHttpBufferSize: 1e8,
  pingTimeout: 60000,      // Increased from 30s to 60s for ingress environments
  pingInterval: 25000,     // Increased from 10s to 25s (must be less than ingress timeout)
  transports: ['websocket', 'polling'],
  allowEIO3: true,
  // Allow upgrades from polling to websocket
  allowUpgrades: true
});

// Log Socket.IO errors
io.on('error', (error) => {
  logger.log('Socket.IO server error: ' + error.message, 'error', false, 'socket:error', { stack: error.stack });
  console.error('Socket.IO server error:', error.message);
});

// Socket.IO auth middleware — same logic as requireLocalOrPin (HTTP)
const authManager = require('./api/middleware/authMiddleware');
io.use((socket, next) => {
  const ip = socket.handshake.address || '';
  // Allow loopback
  if (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' || ip.endsWith('::1')) {
    return next();
  }
  // Allow Docker internal in HA addon mode
  if (IS_HA_ADDON && (ip.startsWith('172.') || ip.startsWith('::ffff:172.') ||
      ip.startsWith('192.168.') || ip.startsWith('::ffff:192.168.') ||
      ip.startsWith('10.') || ip.startsWith('::ffff:10.'))) {
    return next();
  }
  // Otherwise require PIN via handshake auth or headers
  const pin = socket.handshake.auth?.pin || socket.handshake.headers?.['x-app-pin'] || '';
  if (pin && authManager.verifyPin(pin)) {
    return next();
  }
  return next(new Error('Authentication required'));
});

// Update service for checking updates
const updateService = require('./services/updateService');

// Backend engine for server-side automation
let backendEngine = null;
try {
  backendEngine = require('./engine/BackendEngine');
} catch (err) {
  console.log('[Server] Backend engine not available:', err.message);
}

// Track active frontend editors (for engine coordination)
const activeEditors = new Set();

// === PERIODIC UPDATE CHECK (every 5 minutes) ===
// Skip update checks in HA add-on - updates come from HA Supervisor, not git
let lastNotifiedVersion = null;
if (!IS_HA_ADDON) {
  setInterval(async () => {
    try {
      const updateInfo = await updateService.checkForUpdates(true); // Force check
      if (updateInfo.hasUpdate && updateInfo.newVersion !== lastNotifiedVersion) {
        lastNotifiedVersion = updateInfo.newVersion;
        io.emit('update-available', updateInfo); // Broadcast to ALL connected clients
        debug(`[Update] Broadcast update notification: ${updateInfo.currentVersion} → ${updateInfo.newVersion}`);
      }
    } catch (err) {
      debug('[Update] Periodic check failed:', err.message);
    }
  }, 5 * 60 * 1000); // Check every 5 minutes
} else {
  debug('[Update] Skipping update checks - HA add-on updates via Supervisor');
}

// Log client connections/disconnections
io.on('connection', (socket) => {
  logger.log(`Socket.IO client connected: ${socket.id}`, 'info', false, 'socket:connect');
  debug(`Socket.IO client connected: ${socket.id}`);

  // === CHECK FOR UPDATES ON CONNECTION ===
  // Skip in HA add-on - updates come from HA Supervisor, not git
  if (!IS_HA_ADDON) {
    (async () => {
      try {
        const updateInfo = await updateService.checkForUpdates();
        if (updateInfo.hasUpdate) {
          socket.emit('update-available', updateInfo);
          debug(`[Update] Notified client of update: ${updateInfo.currentVersion} → ${updateInfo.newVersion}`);
        }
      } catch (err) {
        debug('[Update] Check failed:', err.message);
      }
    })();
  }

  // === CLIENT LOGGING ===
  socket.on('log', ({ message, level, timestamp }) => {
    logger.log(message, level, false, 'node:log', { timestamp });
  });

  socket.on('subscribe-logs', () => {
    const logListener = (message, level) => {
      socket.emit('log', { message, level, timestamp: new Date() });
    };
    logger.on('log', logListener);
    socket.on('disconnect', () => logger.off('log', logListener));
  });

  // === HA TOKEN FROM CLIENT ===
  let clientHAToken = null;
  socket.on('set-ha-token', (token) => {
    clientHAToken = token;
    logger.log('HA token received from client', 'info');
  });

  // === HA CONNECTION STATUS REQUEST ===
  socket.on('request-ha-status', () => {
    debug('[HA Status] Request received');
    const haManager = deviceManagers.getManager('ha_');
    debug('[HA Status] haManager type:', typeof haManager);
    
    if (haManager && typeof haManager.getConnectionStatus === 'function') {
      const status = haManager.getConnectionStatus();
      debug('[HA Status] getConnectionStatus returned:', status);
      socket.emit('ha-connection-status', {
        connected: status.isConnected,
        wsConnected: status.wsConnected,
        deviceCount: status.deviceCount,
        host: status.host
      });
    } else {
      debug('[HA Status] getConnectionStatus not available, checking direct props');
      // Try direct access as fallback
      if (haManager) {
        debug('[HA Status] Direct isConnected:', haManager.isConnected);
        debug('[HA Status] Direct devices length:', haManager.devices?.length);
      }
      socket.emit('ha-connection-status', {
        connected: false,
        wsConnected: false,
        deviceCount: 0,
        host: 'Manager issue'
      });
    }
  });

  // === 5-DAY FORECAST REQUEST ===
  socket.on('request-forecast', async () => {
    try {
      const forecast = await fetchForecastData(true, clientHAToken);
      if (Array.isArray(forecast) && forecast.length > 0) {
        socket.emit('forecast-update', forecast);
        logger.log('Sent forecast to client', 'info');
      } else {
        logger.log('No forecast data to send', 'warn');
      }
    } catch (err) {
      logger.log(`Forecast request failed: ${err.message}`, 'error');
      console.error('Forecast request failed:', err);
    }
  });

  // === WEATHER REQUEST ===
  socket.on('request-weather-update', async () => {
    try {
      const weather = await fetchWeatherData(true);
      if (weather) {
        socket.emit('weather-update', weather);
        logger.log('Sent weather to client', 'info');
      } else {
        logger.log('No weather data to send', 'warn');
      }
    } catch (err) {
      logger.log(`Weather request failed: ${err.message}`, 'error');
      console.error('Weather request failed:', err);
    }
  });

  // === HOURLY RAIN FORECAST REQUEST ===
  socket.on('request-hourly-rain', async (data = {}) => {
    try {
      const dayOffset = data.dayOffset || 0;
      const haToken = process.env.HA_TOKEN;
      const hourlyRain = await fetchHourlyRainForecast(dayOffset, haToken);
      if (hourlyRain) {
        socket.emit('hourly-rain-update', hourlyRain);
        logger.log(`Sent hourly rain forecast for day ${dayOffset} to client`, 'info');
      } else {
        socket.emit('hourly-rain-update', { error: 'No hourly rain data available' });
        logger.log('No hourly rain data to send', 'warn');
      }
    } catch (err) {
      logger.log(`Hourly rain request failed: ${err.message}`, 'error');
      console.error('Hourly rain request failed:', err);
      socket.emit('hourly-rain-update', { error: err.message });
    }
  });

  // === TTS ANNOUNCEMENT REQUEST ===
  socket.on('request-tts', async (data = {}) => {
    try {
      const { entityId, message, options } = data;
      logger.log(`[TTS] Received request: entityId=${entityId}, message="${message?.substring(0, 50)}...", service=${options?.tts_service}, tts_entity=${options?.tts_entity_id}`, 'info');
      
      if (!entityId || !message) {
        logger.log(`[TTS] Missing entityId or message`, 'error');
        socket.emit('tts-result', { success: false, error: 'Missing entityId or message' });
        return;
      }
      const haManager = deviceManagers.getManager('ha_');
      if (!haManager || !haManager.speakTTS) {
        logger.log(`[TTS] HA manager not available`, 'error');
        socket.emit('tts-result', { success: false, error: 'HA manager not available' });
        return;
      }
      const result = await haManager.speakTTS(entityId, message, options || {});
      logger.log(`[TTS] Result: ${JSON.stringify(result)}`, 'info');
      socket.emit('tts-result', result);
    } catch (err) {
      logger.log(`TTS request failed: ${err.message}`, 'error');
      socket.emit('tts-result', { success: false, error: err.message });
    }
  });

  // === MEDIA PLAYERS LIST REQUEST ===
  socket.on('request-media-players', async () => {
    try {
      const haManager = deviceManagers.getManager('ha_');
      logger.log(`Media players request - haManager exists: ${!!haManager}, has getMediaPlayers: ${!!haManager?.getMediaPlayers}`, 'info');
      if (!haManager || !haManager.getMediaPlayers) {
        logger.log('Media players request - no HA manager or method', 'warn');
        socket.emit('media-players', []);
        return;
      }
      const players = await haManager.getMediaPlayers();
      logger.log(`Media players found: ${players.length}`, 'info');
      socket.emit('media-players', players);
    } catch (err) {
      logger.log(`Media players request failed: ${err.message}`, 'error');
      socket.emit('media-players', []);
    }
  });

  // === TTS ENTITIES LIST REQUEST ===
  socket.on('request-tts-entities', async () => {
    try {
      const haManager = deviceManagers.getManager('ha_');
      if (!haManager || !haManager.getTtsEntities) {
        logger.log('TTS entities request - no HA manager or getTtsEntities method', 'warn');
        socket.emit('tts-entities', []);
        return;
      }
      const entities = await haManager.getTtsEntities();
      logger.log(`TTS entities found: ${entities.length}`, 'info');
      socket.emit('tts-entities', entities);
    } catch (err) {
      logger.log(`TTS entities request failed: ${err.message}`, 'error');
      socket.emit('tts-entities', []);
    }
  });

  // === ELEVENLABS VOICES LIST REQUEST ===
  socket.on('request-elevenlabs-voices', async () => {
    try {
      const elevenLabs = require('./tts/elevenLabsService');
      const result = await elevenLabs.getVoices();
      if (result.success) {
        socket.emit('elevenlabs-voices', result.voices);
      } else {
        socket.emit('elevenlabs-voices', { error: result.error });
      }
    } catch (err) {
      logger.log(`ElevenLabs voices request failed: ${err.message}`, 'error');
      socket.emit('elevenlabs-voices', { error: err.message });
    }
  });

  // === CHATTERBOX STATUS CHECK ===
  socket.on('request-chatterbox-status', async () => {
    try {
      const chatterbox = require('./tts/chatterboxService');
      const result = await chatterbox.isAvailable();
      socket.emit('chatterbox-status', result);
    } catch (err) {
      socket.emit('chatterbox-status', { available: false, error: err.message });
    }
  });

  // === CHATTERBOX VOICES LIST REQUEST ===
  socket.on('request-chatterbox-voices', async () => {
    try {
      const chatterbox = require('./tts/chatterboxService');
      const result = await chatterbox.getVoices();
      if (result.success) {
        socket.emit('chatterbox-voices', result.voices);
      } else {
        socket.emit('chatterbox-voices', { error: result.error });
      }
    } catch (err) {
      logger.log(`Chatterbox voices request failed: ${err.message}`, 'error');
      socket.emit('chatterbox-voices', { error: err.message });
    }
  });

  // === CHATTERBOX TTS REQUEST ===
  socket.on('request-chatterbox-tts', async (data = {}) => {
    try {
      const { message, voiceId, mediaPlayerId, mediaPlayerIds } = data;
      if (!message) {
        socket.emit('chatterbox-tts-result', { success: false, error: 'No message provided' });
        return;
      }

      const chatterbox = require('./tts/chatterboxService');
      const result = await chatterbox.generateSpeech(message, { voiceId });

      if (!result.success) {
        socket.emit('chatterbox-tts-result', { success: false, error: result.error });
        return;
      }

      // Support both single mediaPlayerId (legacy) and mediaPlayerIds array (new)
      let speakerIds = [];
      if (mediaPlayerIds && Array.isArray(mediaPlayerIds) && mediaPlayerIds.length > 0) {
        speakerIds = mediaPlayerIds;
      } else if (mediaPlayerId) {
        speakerIds = [mediaPlayerId];
      }

      // Play on all specified speakers
      if (speakerIds.length > 0) {
        const haManager = deviceManagers.getManager('ha_');
        if (haManager) {
          // Build the full URL to the audio file
          const port = process.env.PORT || 3000;
          const host = process.env.PUBLIC_URL || `http://localhost:${port}`;
          const audioUrl = `${host}${result.audioUrl}`;
          
          // Play on each speaker
          for (const speakerId of speakerIds) {
            const cleanEntityId = speakerId.startsWith('ha_') ? speakerId.slice(3) : speakerId;
            
            try {
              await fetch(`${process.env.HA_HOST}/api/services/media_player/play_media`, {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${process.env.HA_TOKEN}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  entity_id: cleanEntityId,
                  media_content_id: audioUrl,
                  media_content_type: 'music'
                })
              });
              logger.log(`Chatterbox TTS played on ${cleanEntityId}`, 'info');
            } catch (playErr) {
              logger.log(`Error playing Chatterbox TTS on ${cleanEntityId}: ${playErr.message}`, 'error');
            }
          }
        }
      }

      socket.emit('chatterbox-tts-result', { 
        success: true, 
        audioUrl: result.audioUrl,
        filename: result.filename,
        durationMs: result.durationMs || 5000 // Pass duration to client for accurate resume timing
      });
    } catch (err) {
      logger.log(`Chatterbox TTS request failed: ${err.message}`, 'error');
      socket.emit('chatterbox-tts-result', { success: false, error: err.message });
    }
  });

  // === CHATTERBOX GENERATE ONLY (no play) ===
  // Used for optimized flow: generate audio while stream is still playing,
  // then pause stream and play the pre-generated audio
  socket.on('generate-chatterbox-tts', async (data = {}) => {
    try {
      const { message, voiceId } = data;
      if (!message) {
        socket.emit('chatterbox-generated', { success: false, error: 'No message provided' });
        return;
      }

      const chatterbox = require('./tts/chatterboxService');
      const result = await chatterbox.generateSpeech(message, { voiceId });

      if (!result.success) {
        socket.emit('chatterbox-generated', { success: false, error: result.error });
        return;
      }

      // Build the full URL to the audio file
      const port = process.env.PORT || 3000;
      const host = process.env.PUBLIC_URL || `http://localhost:${port}`;
      const fullAudioUrl = `${host}${result.audioUrl}`;

      socket.emit('chatterbox-generated', { 
        success: true, 
        audioUrl: fullAudioUrl,
        filename: result.filename,
        durationMs: result.durationMs || 5000
      });
    } catch (err) {
      logger.log(`Chatterbox generate failed: ${err.message}`, 'error');
      socket.emit('chatterbox-generated', { success: false, error: err.message });
    }
  });

  // === PLAY MEDIA ON SPEAKERS ===
  // Plays a pre-generated audio URL on specified speakers
  socket.on('play-media-on-speakers', async (data = {}) => {
    try {
      const { audioUrl, mediaPlayerIds } = data;
      if (!audioUrl || !mediaPlayerIds?.length) {
        socket.emit('play-media-result', { success: false, error: 'Missing audioUrl or mediaPlayerIds' });
        return;
      }

      const haManager = deviceManagers.getManager('ha_');
      if (!haManager) {
        socket.emit('play-media-result', { success: false, error: 'HA manager not available' });
        return;
      }

      for (const speakerId of mediaPlayerIds) {
        const cleanEntityId = speakerId.startsWith('ha_') ? speakerId.slice(3) : speakerId;
        
        try {
          await fetch(`${process.env.HA_HOST}/api/services/media_player/play_media`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${process.env.HA_TOKEN}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              entity_id: cleanEntityId,
              media_content_id: audioUrl,
              media_content_type: 'music',
              enqueue: 'replace'  // Replace any queued media, don't add to queue
            })
          });
          logger.log(`Played media on ${cleanEntityId}`, 'info');
        } catch (playErr) {
          logger.log(`Error playing media on ${cleanEntityId}: ${playErr.message}`, 'error');
        }
      }

      socket.emit('play-media-result', { success: true });
    } catch (err) {
      logger.log(`Play media failed: ${err.message}`, 'error');
      socket.emit('play-media-result', { success: false, error: err.message });
    }
  });

  // === AUDIO MIXER TTS ===
  // Generate TTS and play it through the unified audio mixer stream
  socket.on('mixer-tts', async (data = {}) => {
    try {
      const { message, voiceId } = data;
      if (!message) {
        socket.emit('mixer-tts-result', { success: false, error: 'No message provided' });
        return;
      }

      const chatterbox = require('./tts/chatterboxService');
      const audioMixer = require('./services/audioMixerService');

      // Generate the TTS audio
      const result = await chatterbox.generateSpeech(message, { voiceId });
      if (!result.success) {
        socket.emit('mixer-tts-result', { success: false, error: result.error });
        return;
      }

      // Play through the mixer (ducks music, plays TTS, resumes)
      // Use filePath directly from result (not audioUrl which is relative)
      const playResult = await audioMixer.playTTS(result.filePath);

      socket.emit('mixer-tts-result', { 
        success: playResult, 
        durationMs: result.durationMs || 5000 
      });
    } catch (err) {
      logger.log(`Mixer TTS failed: ${err.message}`, 'error');
      socket.emit('mixer-tts-result', { success: false, error: err.message });
    }
  });

  // === ELEVENLABS TTS REQUEST ===
  socket.on('request-elevenlabs-tts', async (data = {}) => {
    try {
      const { message, voiceId, mediaPlayerId, mediaPlayerIds } = data;
      if (!message) {
        socket.emit('elevenlabs-tts-result', { success: false, error: 'No message provided' });
        return;
      }

      const elevenLabs = require('./tts/elevenLabsService');
      const result = await elevenLabs.generateSpeech(message, { voiceId });

      if (!result.success) {
        socket.emit('elevenlabs-tts-result', { success: false, error: result.error });
        return;
      }

      // Support both single mediaPlayerId (legacy) and mediaPlayerIds array (new)
      let speakerIds = [];
      if (mediaPlayerIds && Array.isArray(mediaPlayerIds) && mediaPlayerIds.length > 0) {
        speakerIds = mediaPlayerIds;
      } else if (mediaPlayerId) {
        speakerIds = [mediaPlayerId];
      }

      // Play on all specified speakers
      if (speakerIds.length > 0) {
        const haManager = deviceManagers.getManager('ha_');
        if (haManager) {
          // Build the full URL to the audio file
          const port = process.env.PORT || 3000;
          const host = process.env.PUBLIC_URL || `http://localhost:${port}`;
          const audioUrl = `${host}${result.audioUrl}`;
          
          // Play on each speaker
          for (const speakerId of speakerIds) {
            const cleanEntityId = speakerId.startsWith('ha_') ? speakerId.slice(3) : speakerId;
            
            // Denon/AVR devices queue media and may repeat - need special handling
            const isDenon = cleanEntityId.toLowerCase().includes('denon') || 
                           cleanEntityId.toLowerCase().includes('avr') ||
                           cleanEntityId.toLowerCase().includes('receiver') ||
                           cleanEntityId.toLowerCase().includes('marantz');
            
            try {
              if (isDenon) {
                // For Denon/HEOS: clear the queue completely before playing
                // 1. Stop playback
                await fetch(`${process.env.HA_HOST}/api/services/media_player/media_stop`, {
                  method: 'POST',
                  headers: {
                    Authorization: `Bearer ${process.env.HA_TOKEN}`,
                    'Content-Type': 'application/json',
                  },
                  body: JSON.stringify({ entity_id: cleanEntityId })
                });
                
                // 2. Clear the playlist/queue
                await fetch(`${process.env.HA_HOST}/api/services/media_player/clear_playlist`, {
                  method: 'POST',
                  headers: {
                    Authorization: `Bearer ${process.env.HA_TOKEN}`,
                    'Content-Type': 'application/json',
                  },
                  body: JSON.stringify({ entity_id: cleanEntityId })
                }).catch(() => {}); // Ignore if not supported
                
                await new Promise(r => setTimeout(r, 500)); // Let commands complete
                
                // 3. Play with enqueue=replace
                await fetch(`${process.env.HA_HOST}/api/services/media_player/play_media`, {
                  method: 'POST',
                  headers: {
                    Authorization: `Bearer ${process.env.HA_TOKEN}`,
                    'Content-Type': 'application/json',
                  },
                  body: JSON.stringify({
                    entity_id: cleanEntityId,
                    media_content_id: audioUrl,
                    media_content_type: 'music',
                    enqueue: 'replace'
                  })
                });
                logger.log(`ElevenLabs TTS played on ${cleanEntityId} (Denon mode)`, 'info');
              } else {
                // For HomePod, Sonos, etc: simple play_media works fine
                await fetch(`${process.env.HA_HOST}/api/services/media_player/play_media`, {
                  method: 'POST',
                  headers: {
                    Authorization: `Bearer ${process.env.HA_TOKEN}`,
                    'Content-Type': 'application/json',
                  },
                  body: JSON.stringify({
                    entity_id: cleanEntityId,
                    media_content_id: audioUrl,
                    media_content_type: 'music'
                  })
                });
                logger.log(`ElevenLabs TTS played on ${cleanEntityId}`, 'info');
              }
            } catch (playErr) {
              logger.log(`Error playing ElevenLabs TTS on ${cleanEntityId}: ${playErr.message}`, 'error');
            }
          }
        }
      }

      socket.emit('elevenlabs-tts-result', { 
        success: true, 
        audioUrl: result.audioUrl,
        filename: result.filename 
      });
    } catch (err) {
      logger.log(`ElevenLabs TTS request failed: ${err.message}`, 'error');
      socket.emit('elevenlabs-tts-result', { success: false, error: err.message });
    }
  });

  // === DISCONNECT ===
  socket.on('disconnect', (reason) => {
    logger.log(`Socket.IO client disconnected: ${socket.id}, Reason: ${reason}`, 'warn', false, 'socket:disconnect');
    debug(`Socket.IO client disconnected: ${socket.id}, Reason: ${reason}`);
    
    // Remove from active editors and update engine
    if (activeEditors.has(socket.id)) {
      activeEditors.delete(socket.id);
      debug(`[Editor] Editor disconnected: ${socket.id}, active editors: ${activeEditors.size}`);
      
      // If no more editors, tell engine to resume device control
      if (activeEditors.size === 0 && backendEngine) {
        backendEngine.setFrontendActive(false);
      }
    }
  });

  // === EDITOR ACTIVE/INACTIVE (for engine coordination) ===
  // Frontend emits this when editor becomes active
  socket.on('editor-active', () => {
    activeEditors.add(socket.id);
    debug(`[Editor] Editor active: ${socket.id}, total active: ${activeEditors.size}`);
    
    // Tell engine to pause device commands while frontend is active
    if (backendEngine) {
      backendEngine.setFrontendActive(true);
    }
    
    // Acknowledge
    socket.emit('editor-active-ack', { activeEditors: activeEditors.size });
  });

  // Frontend sends heartbeat every 30 seconds to keep frontend-active status alive
  socket.on('editor-heartbeat', () => {
    if (activeEditors.has(socket.id) && backendEngine) {
      backendEngine.frontendHeartbeat();
    }
  });

  // Frontend emits this when user explicitly wants engine to take over
  socket.on('editor-inactive', () => {
    activeEditors.delete(socket.id);
    debug(`[Editor] Editor inactive: ${socket.id}, remaining active: ${activeEditors.size}`);
    
    // If no more active editors, resume engine device control
    if (activeEditors.size === 0 && backendEngine) {
      backendEngine.setFrontendActive(false);
    }
    
    socket.emit('editor-inactive-ack', { activeEditors: activeEditors.size });
  });
});

// Simple version endpoint - returns app version from package.json
app.get('/api/version', (req, res) => {
  const packageJson = require('../package.json');
  res.json({ 
    version: packageJson.version,
    name: packageJson.name,
    isAddon: IS_HA_ADDON
  });
});

// Endpoint to download Local Agent files for addon users
app.get('/api/agent/download/:file', (req, res) => {
  const { file } = req.params;
  const allowedFiles = ['t2_agent.py', 'start_agent.bat', 'README.md'];
  
  if (!allowedFiles.includes(file)) {
    return res.status(404).json({ error: 'File not found' });
  }
  
  const agentDir = path.join(__dirname, 'localAgent');
  const filePath = path.join(agentDir, file);
  
  res.download(filePath, file, (err) => {
    if (err) {
      console.error('Agent file download error:', err);
      res.status(500).json({ error: 'Failed to download file' });
    }
  });
});

// List available agent files
app.get('/api/agent/files', (req, res) => {
  res.json({
    description: 'Local Agent files for controlling Chatterbox from T2 addon',
    files: [
      { name: 't2_agent.py', description: 'Python agent script (main file)' },
      { name: 'start_agent.bat', description: 'Windows batch file to start agent' },
      { name: 'README.md', description: 'Setup instructions' }
    ],
    downloadUrl: '/api/agent/download/'
  });
});

// Endpoint to list plugins - Moved before static files to ensure priority
app.get('/api/plugins', async (req, res) => {
  debug('API Request: /api/plugins');
  try {
    const pluginsDir = path.join(__dirname, '../plugins');
    debug('Looking for plugins in:', pluginsDir);
    
    // Ensure directory exists
    try {
      await fs.access(pluginsDir);
    } catch {
      debug('Plugins directory not found, creating...');
      await fs.mkdir(pluginsDir, { recursive: true });
    }

    const files = await fs.readdir(pluginsDir);
    const jsFiles = files.filter(file => file.endsWith('.js'));
    
    // Sort: 00_ infrastructure files first (alphabetically), then other files alphabetically
    jsFiles.sort((a, b) => {
      const aIsInfra = a.startsWith('00_');
      const bIsInfra = b.startsWith('00_');
      if (aIsInfra && !bIsInfra) return -1;  // a comes first
      if (!aIsInfra && bIsInfra) return 1;   // b comes first
      return a.localeCompare(b);              // alphabetical within same type
    });
    
    const pluginPaths = jsFiles.map(file => `plugins/${file}`);
    debug('Found plugins (sorted):', pluginPaths.length, 'files');
    res.json(pluginPaths);
  } catch (error) {
    logger.log(`Failed to list plugins: ${error.message}`, 'error', false, 'plugins:error', { stack: error.stack });
    console.error(`Failed to list plugins: ${error.message}`);
    res.status(500).json({ error: 'Failed to list plugin files' });
  }
});

// Serve index.html with correct base URL for HA ingress
// This must come BEFORE express.static to intercept the root path
app.get('/', async (req, res) => {
  try {
    const indexPath = path.join(__dirname, '../frontend/index.html');
    let html = await fs.readFile(indexPath, 'utf8');
    
    // Check if this is an HA ingress request
    // HA Ingress sets X-Ingress-Path header with the full path
    let ingressPath = req.headers['x-ingress-path'];
    
    // Fallback: Check X-Forwarded-Prefix (some HA versions use this)
    if (!ingressPath) {
      ingressPath = req.headers['x-forwarded-prefix'];
    }
    
    // Fallback: Check if we're in addon mode and extract from Referer
    if (!ingressPath && IS_HA_ADDON) {
      const referer = req.headers['referer'] || '';
      const match = referer.match(/\/api\/hassio_ingress\/[^/]+/);
      if (match) {
        ingressPath = match[0] + '/';
      }
    }
    
    // Log headers in addon mode for debugging (first request only)
    if (IS_HA_ADDON && !app._ingressLogged) {
      if (DEBUG) console.log('[Ingress Debug] Request headers:', JSON.stringify(req.headers, null, 2));
      app._ingressLogged = true;
    }
    
    if (ingressPath) {
      // Ensure path ends with /
      if (!ingressPath.endsWith('/')) ingressPath += '/';
      // Inject base tag for HA ingress - ensures all relative paths work
      const baseTag = `<base href="${ingressPath}">`;
      html = html.replace('<head>', `<head>\n    ${baseTag}`);
      if (DEBUG) console.log(`[Ingress] Serving index.html with base: ${ingressPath}`);
    }
    
    res.type('html').send(html);
  } catch (error) {
    console.error('Error serving index.html:', error);
    res.status(500).send('Error loading application');
  }
});

// Serve static files
app.use(express.static(path.join(__dirname, '../frontend')));
app.use('/custom_nodes', express.static(path.join(__dirname, '../frontend/custom_nodes')));
// Plugins: disable caching to ensure fresh code on refresh
app.use('/plugins', (req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  next();
}, express.static(path.join(__dirname, '../plugins')));
app.use('/tools', express.static(path.join(__dirname, '../../tools')));
app.use('/audio', express.static(path.join(__dirname, '../audio'))); // TTS audio files

// HLS Streams - serve FFmpeg-generated HLS segments for live camera viewing
// Uses no-cache headers since segments are constantly updated
// NOTE: Streams are created in backend/streams/ (not backend/src/streams/)
app.use('/streams', (req, res, next) => {
  // Allow CORS for HLS.js
  res.set('Access-Control-Allow-Origin', '*');
  // Short cache for .ts segments, no cache for .m3u8 playlist
  if (req.path.endsWith('.m3u8')) {
    res.set('Cache-Control', 'no-cache, no-store');
    res.set('Content-Type', 'application/vnd.apple.mpegurl');
  } else if (req.path.endsWith('.ts')) {
    res.set('Cache-Control', 'max-age=10');
    res.set('Content-Type', 'video/mp2t');
  }
  next();
}, express.static(path.join(__dirname, '../streams')));  // Go up one level from src/


// Debug Dashboard - accessible at /debug from any environment
// Local: http://localhost:3000/debug
// Add-on: http://[ha-url]/api/hassio_ingress/[token]/debug
app.get('/debug', (req, res) => {
  // Disable caching so updates are seen immediately
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.sendFile(path.join(__dirname, 'debug_dashboard.html'));
});



// Endpoint to list custom node files
app.get('/api/custom-nodes', async (req, res) => {
  try {
    const customNodesDir = path.join(__dirname, 'frontend/custom_nodes');
    async function getJsFiles(dir, baseDir = customNodesDir) {
      let results = [];
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        const relativePath = path.relative(baseDir, fullPath).replace(/\\/g, '/');
        if (entry.isDirectory()) {
          if (entry.name !== 'deprecated') {
            results = results.concat(await getJsFiles(fullPath, baseDir));
          }
        } else if (entry.isFile() && entry.name.endsWith('.js')) {
          results.push(`custom_nodes/${relativePath}`);
        }
      }
      return results;
    }
    const jsFiles = await getJsFiles(customNodesDir);
    res.json(jsFiles);
  } catch (error) {
    logger.log(`Failed to list custom nodes: ${error.message}`, 'error', false, 'custom-nodes:error', { stack: error.stack });
    console.error(`Failed to list custom nodes: ${error.message}`);
    res.status(500).json({ error: 'Failed to list custom node files' });
  }
});

// New endpoint to fetch HA token (securely)
app.get('/api/ha-token', (req, res) => {
  try {
    const token = process.env.HA_TOKEN || '';
    res.json({ success: true, token: token ? '********' : '' });
  } catch (error) {
    logger.log(`Failed to fetch HA token: ${error.message}`, 'error', false, 'ha-token:fetch');
    res.status(500).json({ success: false, error: error.message });
  }
});

// New endpoint to fetch Home Assistant config
app.get('/api/config', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '') || process.env.HA_TOKEN;
    if (!token) throw new Error('No Home Assistant token provided');
    const haHost = process.env.HA_HOST || 'http://localhost:8123';
    const response = await fetch(`${haHost}/api/config`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const config = await response.json();
    res.json({
      success: true,
      isAddon: IS_HA_ADDON,
      timezone: config.time_zone,
      latitude: config.latitude,
      longitude: config.longitude,
      locationName: config.location_name || 'Home',
      elevation: config.elevation
    });
    logger.log('Fetched HA config', 'info', false, 'config:fetch');
  } catch (error) {
    logger.log(`Failed to fetch HA config: ${error.message}`, 'error', false, 'config:fetch');
    res.status(500).json({ success: false, error: error.message, isAddon: IS_HA_ADDON });
  }
});

// ============================================================================
// EXAMPLE GRAPH API - Serve starter graph for new users
// ============================================================================
app.get('/api/examples/starter', async (req, res) => {
  try {
    const examplePath = path.join(__dirname, '..', 'examples', 'starter_graph.json');
    try {
      await fs.access(examplePath);
    } catch {
      return res.status(404).json({ success: false, error: 'Starter graph not found' });
    }
    const graphData = await fs.readFile(examplePath, 'utf8');
    res.json({ success: true, graph: JSON.parse(graphData) });
    logger.log('Served starter example graph', 'info', false, 'examples:load');
  } catch (error) {
    logger.log(`Failed to load starter graph: ${error.message}`, 'error', false, 'examples:load');
    res.status(500).json({ success: false, error: error.message });
  }
});

// New endpoint to fetch sunrise/sunset
app.get('/api/sun/times', async (req, res) => {
  try {
    const token = req.headers.authorization?.replace('Bearer ', '') || process.env.HA_TOKEN;
    if (!token) throw new Error('No Home Assistant token provided');
    const haHost = process.env.HA_HOST || 'http://localhost:8123';
    const sunResponse = await fetch(`${haHost}/api/states/sun.sun`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!sunResponse.ok) throw new Error(`HTTP ${sunResponse.status}`);
    const sun = await sunResponse.json();
    const configResponse = await fetch(`${haHost}/api/config`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!configResponse.ok) throw new Error(`HTTP ${configResponse.status}`);
    const config = await configResponse.json();
    res.json({
      success: true,
      sunrise: sun.attributes.next_rising,
      sunset: sun.attributes.next_setting,
      timezone: config.time_zone || req.query.timezone || 'America/Los_Angeles',
      latitude: config.latitude || req.query.latitude || 34.0522,
      longitude: config.longitude || req.query.longitude || -118.2437,
      city: req.query.city || config.location_name || 'Los Angeles'
    });
    logger.log(`Fetched sun times for ${config.location_name || 'Los Angeles'}`, 'info', false, 'sun:fetch');
  } catch (error) {
    logger.log(`Failed to fetch sun times: ${error.message}`, 'error', false, 'sun:fetch');
    res.status(500).json({ success: false, error: error.message });
  }
});

// ============================================================================
// RADIO STREAM SEARCH API - Proxy to radio-browser.info (avoids CORS)
// ============================================================================
const RADIO_API_SERVERS = [
  'https://de1.api.radio-browser.info',
  'https://nl1.api.radio-browser.info', 
  'https://at1.api.radio-browser.info',
  'https://de2.api.radio-browser.info'
];

app.get('/api/streams/search', async (req, res) => {
  try {
    const { q, tag, limit = 25 } = req.query;
    let path;
    
    if (tag) {
      path = `/json/stations/bytag/${encodeURIComponent(tag)}?limit=${limit}&hidebroken=true&order=votes&reverse=true`;
    } else if (q) {
      // Use 'search' endpoint for fuzzy name matching (finds all SomaFM channels, etc.)
      path = `/json/stations/search?name=${encodeURIComponent(q)}&limit=${limit}&hidebroken=true&order=votes&reverse=true`;
    } else {
      path = `/json/stations/topvote?limit=${limit}&hidebroken=true`;
    }
    
    // Try each server until one works
    let lastError;
    for (const server of RADIO_API_SERVERS) {
      try {
        const response = await fetch(server + path, {
          headers: { 'User-Agent': 'T2AutoTron/2.1' },
          signal: AbortSignal.timeout(5000) // 5 second timeout per server
        });
        
        if (!response.ok) {
          lastError = new Error(`${server} returned ${response.status}`);
          continue; // Try next server
        }
        
        const results = await response.json();
        
        // Filter and transform results
        const stations = results
          .filter(s => s.url_resolved && s.codec)
          .map(s => ({
            name: s.name,
            url: s.url_resolved,
            country: s.country,
            tags: s.tags,
            codec: s.codec,
            bitrate: s.bitrate,
            votes: s.votes,
            favicon: s.favicon
          }));
        
        return res.json({ success: true, stations });
      } catch (err) {
        lastError = err;
        // Continue to next server
      }
    }
    
    // All servers failed
    throw lastError || new Error('All radio API servers unavailable');
  } catch (error) {
    logger.log(`Stream search error: ${error.message}`, 'error');
    res.status(500).json({ success: false, error: error.message, stations: [] });
  }
});

// SomaFM channels - direct from their official API
app.get('/api/streams/somafm', async (req, res) => {
  try {
    const response = await fetch('https://somafm.com/channels.json', {
      headers: { 'User-Agent': 'T2AutoTron/2.1' },
      signal: AbortSignal.timeout(10000)
    });
    
    if (!response.ok) {
      throw new Error(`SomaFM API returned ${response.status}`);
    }
    
    const data = await response.json();
    
    // Transform to our station format
    const stations = data.channels.map(ch => {
      // Always use the known good direct stream URL pattern
      // SomaFM's API returns playlist URLs (.pls) but we want direct MP3 streams
      const streamUrl = `https://ice1.somafm.com/${ch.id}-128-mp3`;
      
      return {
        name: `SomaFM ${ch.title}`,
        url: streamUrl,
        description: ch.description,
        genre: ch.genre,
        listeners: ch.listeners,
        image: ch.largeimage || ch.image
      };
    });
    
    res.json({ success: true, stations });
  } catch (error) {
    logger.log(`SomaFM fetch error: ${error.message}`, 'error');
    res.status(500).json({ success: false, error: error.message, stations: [] });
  }
});

// ============================================================================
// SETTINGS API - Read/Write .env file (extracted to settingsRoutes.js)
// ============================================================================
const settingsRoutes = require('./api/routes/settingsRoutes');
app.use('/api/settings', settingsRoutes);


// Increase body limit for large graphs (107+ nodes = ~2MB)
app.use(express.json({ limit: '5mb' }));

// --- Security middleware (BEFORE routes) ---
app.use(require('./api/middleware/csp'));
app.use(require('./config/cors'));

// Rate limiting on API endpoints
const rateLimit = require('express-rate-limit');
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: IS_HA_ADDON ? 0 : 5000, // 0 = unlimited in addon (local only), 5000 for desktop
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later' }
});
app.use('/api/', apiLimiter);

// Telegram routes
const telegramRoutes = require('./api/routes/telegramRoutes');
app.use('/api/telegram', telegramRoutes);

// Update routes
const updateRoutes = require('./api/updateRoutes');
app.use('/api/update', updateRoutes);

// Camera routes
const cameraRoutes = require('./api/cameras');
app.use('/api/cameras', cameraRoutes);

// Engine routes (backend automation engine)
const engineRoutes = require('./api/routes/engineRoutes');
app.use('/api/engine', engineRoutes);

// Agent clip tray (validated fragments from the desktop clip relay)
const clipRoutes = require('./api/routes/clipRoutes');
app.use('/api/engine', clipRoutes);

// Stock price routes (Yahoo Finance proxy for StockPriceNode)
const stockRoutes = require('./api/routes/stockRoutes');
app.use('/api/stock', stockRoutes);

// Shared logic API (serves calculation functions for frontend)
const sharedLogicRoutes = require('./api/routes/sharedLogicRoutes');
app.use('/api/shared-logic', sharedLogicRoutes);

// Debug Dashboard API routes
const debugRoutes = require('./api/routes/debugRoutes');
app.use('/api/debug', debugRoutes);

// Audio Mixer routes (unified stream with TTS mixing)
const audioRoutes = require('./api/routes/audioRoutes');
app.use('/api/audio', audioRoutes);

// Media player routes (Internet Radio, streaming)
const createMediaRoutes = require('./api/routes/mediaRoutes');
app.use('/api/media', createMediaRoutes(io));

// Local Agent download routes (for Chatterbox control)
const agentRoutes = require('./api/routes/agentRoutes');
app.use('/api/agent', agentRoutes);

// Weather history (station history viewer)
const weatherHistoryRoutes = require('./api/routes/weatherHistoryRoutes');
app.use('/api/weather-history', weatherHistoryRoutes);

// Initialize DeviceService
debug('Initializing DeviceService...');
async function initializeDeviceService() {
  const managers = await loadManagers();
  const deviceService = new DeviceService(managers, {
    controlDeviceBase: deviceManagers.controlDevice,
    initializeDevices: deviceManagers.initializeDevices
  });
  debug('DeviceService initialized with managers:', Object.keys(managers));
  return deviceService;
}

// Load routes
async function setupRoutes(deviceService) {
  await loadRoutes(app, io, deviceService);
  debug('Routes set up successfully');
}

async function displayBanner() {
  const banner = figlet.textSync('T2Automations', { font: 'Slant' });
  console.log(chalk.green(banner));
  console.log(chalk.cyan('Welcome to T2Automations - Visual Node-Based Home Automation'));
  await logger.log('Server starting', 'info', false, 'banner:display');
}

async function initializeModules(deviceService) {
  debug('Setting up notifications...');
  const notificationEmitter = await setupNotifications(io);
  io.sockets.notificationEmitter = notificationEmitter;
  debug('Notifications set up');

  debug('Initializing devices...');
  try {
    const devices = await deviceService.initialize(io, notificationEmitter, logger.log.bind(logger));
    deviceService.setIo(io);
    debug(`Initialized devices: ${Object.keys(devices).length} types`);
    // Force emit Hue status after device init (for debug)
    try {
      const { emitHueStatus } = require('./devices/managers/hueManager');
      const allDevices = deviceService.getAllDevices();
      const hueLights = allDevices['hue_'] || [];
      emitHueStatus(io, hueLights.length > 0, process.env.HUE_BRIDGE_IP, hueLights.length);
    } catch (e) {
      console.log('[server.js] Could not emit initial hue status:', e.message);
    }
  } catch (error) {
    console.error('Failed to initialize devices:', error.message);
    logger.log(`Failed to initialize devices: ${error.message}`, 'error', false, 'devices:init:error', { stack: error.stack });
  }

  // Weather history: backfill gaps from Ambient, then poll every 5 minutes
  // and push each new reading to browsers over socket.io.
  setHistoryPointHandler((reading) => {
    if (reading) io.emit('weather-history-point', reading);
  });
  initWeatherHistory().catch((err) => console.error('Weather history init failed:', err.message));

  debug('Fetching initial weather data...');
  const initialWeather = await fetchWeatherData(true);
  debug('Initial weather data:', initialWeather ? 'received' : 'none');

  debug('Fetching initial forecast data...');
  const initialForecast = await fetchForecastData(true);
  debug('Initial forecast data:', initialForecast ? `${initialForecast.length} days` : 'none');

  if (initialWeather) {
    io.emit('weather-update', initialWeather);
    debug('Emitted initial weather-update');
    await logger.log('Emitted initial weather-update', 'info', false, 'weather-update:initial');
  }

  if (initialForecast) {
    io.emit('forecast-update', initialForecast);
    debug('Emitted initial forecast-update');
    await logger.log('Emitted initial forecast-update', 'info', false, 'forecast-update:initial');
  }

  debug('Weather data fetched');

  let lastWeatherDate = null;
  let lastForecastDate = null;

  setInterval(async () => {
    debug('Fetching periodic weather data...');
    const updatedWeather = await fetchWeatherData(true);

    debug('Fetching periodic forecast data...');
    const updatedForecast = await fetchForecastData(true);

    if (updatedWeather && (!lastWeatherDate || updatedWeather.date !== lastWeatherDate)) {
      io.emit('weather-update', updatedWeather);
      lastWeatherDate = updatedWeather.date;
      debug('Emitted periodic weather-update');
      await logger.log('Emitted weather-update with new data', 'info', false, 'weather-update:periodic');
    }

    if (updatedForecast && updatedForecast.length > 0 && (!lastForecastDate || updatedForecast[0]?.date !== lastForecastDate)) {
      io.emit('forecast-update', updatedForecast);
      lastForecastDate = updatedForecast[0]?.date;
      debug('Emitted periodic forecast-update');
      await logger.log('Emitted forecast-update with new data', 'info', false, 'forecast-update:periodic');
    }
  }, 3 * 60 * 1000);

  io.on('connection', require('./api/socketHandlers')(deviceService));

  // Initialize backend engine
  debug('Initializing backend automation engine...');
  try {
    const { initEngineSocketHandlers, autoStartEngine } = require('./api/engineSocketHandlers');
    initEngineSocketHandlers(io);
    await autoStartEngine();
    debug('Backend engine initialized');
  } catch (error) {
    console.error('[Engine] Initialization error:', error.message);
    debug('Backend engine initialization failed:', error.message);
  }

  // Start the desktop clip relay poller (no-op unless CLIP_RELAY_URL is set)
  try {
    const { startPoller } = require('./services/clipRelay');
    startPoller();
  } catch (error) {
    console.warn('[ClipRelay] Failed to start poller:', error.message);
  }
}

async function startServer() {
  try {
    debug('Starting server setup...');
    await displayBanner();
    debug('Connecting to MongoDB...');
    await connectMongoDB();
    debug('Initializing DeviceService...');
    const deviceService = await initializeDeviceService();
    debug('Setting up routes...');
    await setupRoutes(deviceService);

    // These fallbacks must be registered after plugin-provided API routes.
    app.use('/api', (req, res) => {
      res.status(404).json({ error: 'Not found' });
    });
    app.use(require('./api/middleware/errorHandler'));

    // Bind the HTTP port before slow device, weather, camera, and engine startup.
    // Home Assistant ingress needs a reachable listener before those optional
    // integrations finish initializing.
    debug('Starting server on port...');
    const PORT = config.get('port');
    const HOST = process.env.HOST || '0.0.0.0';
    server.listen(PORT, HOST, () => {
      logger.log(`Server running on http://${HOST}:${PORT}`, 'info', false, 'server:start');
      console.log(chalk.cyan(`✓ Server running on http://${HOST}:${PORT}`));
    });

    debug('Initializing modules...');
    await initializeModules(deviceService);
    
    // Initialize Camera Service (always-on frame capture for ML)
    // Set DISABLE_CAMERAS=true in .env to skip camera startup
    const CAMERAS_ENABLED = process.env.DISABLE_CAMERAS !== 'true';
    if (CAMERAS_ENABLED) {
      debug('Initializing Camera Service...');
      try {
        const { cameraService } = require('./cameras');
        await cameraService.initialize();
        cameraService.startAll();
        console.log('[CameraService] ✓ Started - cameras capturing for ML pipeline');
      } catch (camErr) {
        console.warn('[CameraService] ⚠ Failed to start:', camErr.message);
        // Non-fatal - server continues without camera service
      }
    } else {
      console.log('[CameraService] ⏸ Disabled via DISABLE_CAMERAS=true');
    }
    
    // Keep-alive is started at the top of this file so the process stays alive
    // while integrations finish initializing after the listener is available.
    
    // Explicitly keep stdin open to prevent exit
    if (process.stdin.isTTY) {
      process.stdin.resume();
    }
    
    if (DEBUG) console.log('[Server] Keep-alive active, handles:', process._getActiveHandles().length);
  } catch (err) {
    console.error('Startup error:', err.message);
    logger.log(`Startup failed: ${err.message}`, 'error', false, 'error:startup');
    process.exit(1);
  }
}

startServer();

// Track if we've received a shutdown signal to prevent double-shutdown
let shuttingDown = false;

// In HA add-on mode (Docker), handle SIGINT/SIGTERM for graceful shutdown
// In desktop mode, ignore SIGINT completely - it's usually VS Code terminal artifacts
// Note: IS_HA_ADDON is already declared at top of file

process.on('SIGINT', async () => {
  console.log('[SIGINT] Received SIGINT signal');
  
  // Desktop mode: ALWAYS ignore SIGINT
  // The user doesn't stop T2 with Ctrl+C - they close the terminal or use Task Manager
  // VS Code terminals constantly send spurious SIGINTs when running other commands
  if (!IS_HA_ADDON) {
    console.log('[SIGINT] Desktop mode - ignoring signal (close terminal to stop server)');
    return;
  }
  
  // HA Add-on mode: Handle graceful shutdown
  // Second Ctrl+C = force exit immediately
  if (shuttingDown) {
    console.log('[SIGINT] Force exiting...');
    process.exit(1);
  }
  
  // If server has been running less than 30 seconds, ignore SIGINT
  // This prevents premature shutdown during startup
  const uptimeMs = Date.now() - startTime;
  if (uptimeMs < 30000) {
    console.log(`[SIGINT] Server only running for ${Math.round(uptimeMs/1000)}s, ignoring signal (likely VS Code artifact)`);
    return;
  }
  
  shuttingDown = true;
  console.log('[SIGINT] Initiating graceful shutdown... (press Ctrl+C again to force exit)');
  await logger.log('Shutting down server', 'info', false, 'shutdown');
  server.close(async () => {
    await mongoose.connection.close();
    process.exit(0);
  });
  
  // Force exit after 5 seconds if graceful shutdown hangs
  setTimeout(() => {
    console.log('[SIGINT] Graceful shutdown timed out, force exiting...');
    process.exit(1);
  }, 5000);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
  logger.log(`Uncaught Exception: ${err.message}`, 'error', false, 'error:uncaught', { stack: err.stack });
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
  logger.log(`Unhandled Rejection: ${reason}`, 'error', false, 'error:unhandled');
});