/* eslint-disable @typescript-eslint/no-misused-promises */
/* eslint-disable @typescript-eslint/no-unsafe-argument */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable no-empty */
import { Inject, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { CallStatus } from '@prisma/client';
import * as twilio from 'twilio';
import { WebSocket, WebSocketServer as WSServer } from 'ws';
import { AudioQualityMonitor, SILENCE_FRAMES } from './audio-converter';
import { ColdStartService } from './cold-start.service';
import {
  getExtractedContact,
  getOrCreateOpenAi,
  socketSessions,
  Turn,
} from './helper';
import { CallStatusService } from './services/call-status.service';
import { IvrLoggerService } from './services/ivr-logger.service';
import { TranscriptService } from './services/transcript.service';

const SHOW_TIMING_MATH = false;

const LOG_EVENT_TYPES = [
  'error',
  'response.content.done',
  'rate_limits.updated',
  'response.done',
  'input_audio_buffer.committed',
  'input_audio_buffer.speech_stopped',
  'input_audio_buffer.speech_started',
  'session.created',
  'session.updated',
];

@WebSocketGateway({
  path: '/voice/stream',
  cors: { origin: '*' },
})
export class VoiceGateway
  implements OnGatewayConnection, OnGatewayDisconnect, OnModuleDestroy
{
  @WebSocketServer()
  server: WSServer;

  private readonly logger = new Logger(VoiceGateway.name);
  private readonly HOST: string;
  private twilioClient: twilio.Twilio;

  constructor(
    @Inject(ConfigService) private readonly config: ConfigService,
    @Inject(ColdStartService)
    private readonly coldStartService: ColdStartService,
    @Inject(CallStatusService)
    private readonly callStatusService: CallStatusService,
    @Inject(TranscriptService)
    private readonly transcriptService: TranscriptService,
    @Inject(IvrLoggerService)
    private readonly ivrLoggerService: IvrLoggerService,
  ) {
    const key = this.config.get<string>('OPENAI_API_KEY');
    const host = this.config.get<string>('HOST');
    const twilioSid = this.config.get<string>('TWILIO_ACCOUNT_SID');
    const twilioToken = this.config.get<string>('TWILIO_AUTH_TOKEN');

    if (!key || !host) {
      throw new Error('OPENAI_API_KEY / HOST environment variable missing');
    }
    if (!twilioSid || !twilioToken) {
      throw new Error(
        'TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN environment variable missing',
      );
    }

    this.HOST = host;

    this.twilioClient = twilio(twilioSid, twilioToken);
  }

  // ---- lifecycle -----------------------------------------------------------
  onModuleDestroy() {
    try {
      // close all connected clients gracefully
      this.server?.clients?.forEach((client) => {
        try {
          client.close();
        } catch {}
      });
    } catch {}
  }

  handleConnection(client: WebSocket) {
    this.logger.log('🔌 [STEP 3] WebSocket client connected to /voice/stream');

    // ---------- per-connection state ----------
    let streamSid = '';
    let latestMediaTimeStamp = 0;
    let lastAssistantItem: string | null = null;
    let responseStartTimestampTwilio: number | null = null;
    let markQueue: any[] = [];
    let lastFrameWallClock = Date.now();
    let goal = '';
    let business = '';
    let callSid = '';

    // Cache call record to avoid repeated database queries
    let cachedCall: { id: string; businessName: string | null } | null = null;

    // openai functions (where the hangup function is called)
    const pendingToolArgs = new Map<string, string>(); // call_id -> JSON (streamed)
    const pendingToolNames = new Map<string, string>(); // call_id -> tool name

    // mark to play hangup after the last audio frame
    let pendingHangup: { reason?: string } | null = null;
    const pendingControl: string[] = []; // queue loading openai until socket is open
    let goodbyeMarkName: string | null = null;
    let hangupTimeout: NodeJS.Timeout | null = null;

    // queue audio frames while upstream is CONNECTING
    const pendingAudio: string[] = [];

    let openAiWs: WebSocket | null = null;
    let transcript: Turn[];

    // send helpers
    const sendOpenAI = (msg: object) => {
      const s = JSON.stringify(msg);
      if (!openAiWs || openAiWs.readyState !== WebSocket.OPEN) {
        pendingControl.push(s); // queue until OPEN
        return;
      }
      openAiWs.send(s);
    };

    const flushAllOpenAI = () => {
      flushPendingAudio();
      if (!openAiWs || openAiWs.readyState !== WebSocket.OPEN) return;
      while (pendingControl.length) openAiWs.send(pendingControl.shift()!);
    };

    const flushPendingAudio = () => {
      if (!openAiWs || openAiWs.readyState !== WebSocket.OPEN) return;
      while (pendingAudio.length) {
        const payload = pendingAudio.shift()!;
        openAiWs.send(
          JSON.stringify({ type: 'input_audio_buffer.append', audio: payload }),
        );
      }
    };

    const handleSpeechStartedEvent = () => {
      this.logger.debug('speech started');
      if (markQueue.length > 0 && responseStartTimestampTwilio !== null) {
        const elapsedTime = latestMediaTimeStamp - responseStartTimestampTwilio;

        if (SHOW_TIMING_MATH) this.logger.log(`elapsed time: ${elapsedTime}`);

        if (lastAssistantItem) {
          const truncateEvent = {
            type: 'conversation.item.truncate',
            item_id: lastAssistantItem,
            content_index: 0,
            audio_end_ms: elapsedTime,
          };
          if (SHOW_TIMING_MATH) {
            this.logger.log(
              `sending barge-in event: ${JSON.stringify(truncateEvent)}`,
            );
          }
          sendOpenAI(truncateEvent);
        }

        // clear speech buffer when talking over the ai
        if (client.readyState === WebSocket.OPEN) {
          client.send(JSON.stringify({ event: 'clear', streamSid }));
        }

        markQueue = [];
        lastAssistantItem = null;
        responseStartTimestampTwilio = null;
      }
    };

    // Attach OpenAI handlers once per OpenAI socket (across Twilio reconnects)
    const attachOpenAiHandlersIfNeeded = (
      openAiWs: WebSocket,
      callSid: string,
    ) => {
      const anyWs = openAiWs as any;
      if (anyWs._rtHandlersAttached) return;
      anyWs._rtHandlersAttached = true;

      openAiWs.on('open', () => {
        this.logger.log('OpenAI connection established');
        this.logger.debug(`Business: ${business}, goal: ${goal}`);
        flushPendingAudio();
        flushAllOpenAI(); // flush any pending control messages
      });

      // NOTE: not async — keep handler returning void to satisfy no-misused-promises
      openAiWs.on('message', (raw: any) => {
        try {
          // normalize the raw data response from the server
          const text =
            typeof raw === 'string'
              ? raw
              : Buffer.isBuffer(raw)
                ? raw.toString('utf8')
                : Buffer.from(raw as ArrayBuffer).toString('utf8');

          const response: any = JSON.parse(text);

          if (LOG_EVENT_TYPES.includes(response.type)) {
            this.logger.log(`OpenAI event: ${response.type}`, response);

            // add the transcript the crude way
            const out0 = response?.response?.output?.[0];
            const t = out0?.content?.[0]?.transcript;

            if (typeof t === 'string' && t.length) {
              transcript.push({ role: out0?.role ?? 'assistant', text: t });

              // Save AI transcript to database using cached call (fire-and-forget)
              if (cachedCall) {
                void (async () => {
                  try {
                    await this.transcriptService.addAssistantTranscript(
                      cachedCall.id,
                      t,
                      { responseId: response.response?.id },
                    );
                  } catch (error) {
                    this.logger.error(`Failed to save AI transcript: ${error}`);
                  }
                })();
              }
            }
          }

          // save the user audio transcript
          if (
            response?.type ===
              'conversation.item.input_audio_transcription.completed' &&
            typeof response.transcript === 'string'
          ) {
            transcript.push({ role: 'user', text: response.transcript });

            // Save user transcript to database (fire-and-forget)
            if (cachedCall) {
              void (async () => {
                try {
                  await this.transcriptService.addHumanTranscript(
                    cachedCall.id,
                    response.transcript,
                    new Date(),
                    new Date(),
                  );
                } catch (error) {
                  this.logger.error(`Failed to save user transcript: ${error}`);
                }
              })();
            }
          }

          if (
            response.type === 'response.output_audio.delta' &&
            response.delta
          ) {
            // Look up the *current* session for this callSid
            const session = socketSessions.get(callSid);
            const currentClient = session?.client;
            const currentStreamSid = session?.streamSid;

            // Direct pass-through: OpenAI (audio/pcmu) → Twilio PCMU
            if (currentClient && currentClient.readyState === WebSocket.OPEN) {
              const pcmuBase64 = response.delta; // OpenAI sends PCMU directly

              // Log metrics occasionally
              if (Math.random() < 0.001) {
                // 0.1% of frames
                const pcmuBuffer = Buffer.from(pcmuBase64, 'base64');
                this.logger.debug(
                  `🔉 [AUDIO] Direct pass-through: PCMU ${pcmuBuffer.length}B (no conversion)`,
                );
              }

              const audioDelta = {
                event: 'media',
                streamSid: currentStreamSid || '',
                media: { payload: pcmuBase64 }, // Send PCMU directly to Twilio
              };
              currentClient.send(JSON.stringify(audioDelta));
            } else {
              this.logger.debug(
                `No active Twilio client for callSid ${callSid}`,
              );
            }

            // first delta from a new response
            if (!responseStartTimestampTwilio) {
              responseStartTimestampTwilio = latestMediaTimeStamp;
              if (SHOW_TIMING_MATH) {
                this.logger.debug(
                  `Setting start time: ${responseStartTimestampTwilio}ms`,
                );
              }
            }

            if (response.item_id) {
              lastAssistantItem = response.item_id;
            }

            // send a mark to the media stream using the latest streamSid and client
            if (
              currentClient &&
              currentClient.readyState === WebSocket.OPEN &&
              currentStreamSid
            ) {
              const markEvent = {
                event: 'mark',
                streamSid: currentStreamSid,
                mark: { name: 'responsePart' },
              };
              currentClient.send(JSON.stringify(markEvent));
              markQueue.push('responsePart');
            }
          }

          if (response.type === 'input_audio_buffer.speech_started') {
            handleSpeechStartedEvent();
          }
          if (response.type === 'input_audio_buffer.speech_stopped') {
            this.logger.debug('speech_stopped received');
          }

          // --- catch function call item to remember the tool name ---
          if (response.type === 'response.output_item.added') {
            const item = response.item;
            if (item?.type === 'function_call' && item?.call_id) {
              pendingToolNames.set(item.call_id, item.name || '');
            }
          }
          // --- args stream in as JSON string chunks ---
          if (response.type === 'response.function_call_arguments.delta') {
            const prev = pendingToolArgs.get(response.call_id) || '';
            pendingToolArgs.set(
              response.call_id,
              prev + (response.delta ?? ''),
            );
          }

          // --- args are complete: execute tool, return output, continue ---
          if (response.type === 'response.function_call_arguments.done') {
            const callId = response.call_id;
            const name = pendingToolNames.get(callId) || 'hangup_call';
            const argsJson = pendingToolArgs.get(callId) || '';

            pendingToolArgs.delete(callId);
            pendingToolNames.delete(callId);

            let args: any = {};
            try {
              args = argsJson ? JSON.parse(argsJson) : {};
            } catch {}

            // run the tool async without making handler async
            void (async () => {
              let output: any = { ok: true };

              try {
                if (name === 'hangup_call') {
                  this.logger.log(
                    `🔚 [TOOL] hangup_call requested for ${callSid}. reason=${args?.reason ?? ''}`,
                  );
                  if (!callSid) throw new Error('No CallSid available');
                  // Defer the actual hangup until Twilio has drained the audio:
                  pendingHangup = { reason: args?.reason };
                  this.logger.debug(
                    `✅ [TOOL] Hangup deferred until audio drains`,
                  );

                  // Set a hard timeout for hangup since mark events are unreliable
                  if (hangupTimeout) clearTimeout(hangupTimeout);
                  hangupTimeout = setTimeout(async () => {
                    this.logger.warn(
                      `⏱️ Hangup timeout after 3s, forcing hangup`,
                    );
                    try {
                      await this.twilioClient
                        .calls(callSid)
                        .update({ status: 'completed' });
                      this.logger.log('Call forcefully completed via Twilio');

                      const prisma = this.coldStartService.getPrismaClient();
                      const call = await prisma.call.findUnique({
                        where: { twilioCallSid: callSid },
                      });
                      if (call) {
                        await this.callStatusService.updateStatus(
                          call.id,
                          CallStatus.COMPLETED,
                          'Call ended by AI (forced)',
                        );
                      }
                    } catch (e) {
                      this.logger.error('Failed to force hangup', e);
                    } finally {
                      pendingHangup = null;
                      goodbyeMarkName = null;
                      hangupTimeout = null;
                    }
                  }, 3000); // 3 second hard timeout
                } else if (name === 'send_dtmf') {
                  this.logger.log(
                    `📞 [TOOL] send_dtmf requested for ${callSid}: digits="${args.digits}"`,
                  );
                  if (!callSid) throw new Error('No CallSid available');

                  // save the ivr
                  const digits = args.digits;
                  const session = socketSessions.get(callSid);
                  if (session?.ivrPath) {
                    // Extract the last few transcript entries to capture menu context
                    const recentTranscript = session.transcript.slice(-5);

                    // Find the last assistant/IVR message that likely contains menu options
                    let menuPrompt = '';
                    let detectedOptions: string[] = [];

                    for (let i = recentTranscript.length - 1; i >= 0; i--) {
                      const turn = recentTranscript[i];
                      if (turn.role === 'assistant') {
                        menuPrompt = turn.text;
                        // Extract menu options (look for patterns like "press 1", "option 2", etc.)
                        const optionMatches = turn.text.match(
                          /(?:press|option|number)\s*(\d)/gi,
                        );
                        if (optionMatches) {
                          detectedOptions = optionMatches.map((m) =>
                            m.replace(/\D/g, ''),
                          );
                        }
                        break;
                      }
                    }

                    session.ivrPath.hops.push({
                      line_start:
                        session.transcript.length - recentTranscript.length + 1,
                      line_end: session.transcript.length,
                      prompt: menuPrompt || 'Menu prompt not captured',
                      heard_options: detectedOptions,
                      chosen_option: digits,
                      dtmf_sent: digits,
                      outcome: 'menu',
                    });
                    session.ivrPath.full_dtmf_sequence += digits;
                    this.logger.debug(
                      `🗺️ [TOOL] IVR path updated: ${session.ivrPath.full_dtmf_sequence}`,
                    );
                    this.logger.debug(
                      `📋 [TOOL] Menu captured: "${menuPrompt.substring(0, 100)}..." Options: [${detectedOptions.join(', ')}]`,
                    );
                  }

                  // Reconnect back to THIS same streaming endpoint with the same custom params
                  const reconnectTwiML = `<Response>
                <Play digits="${args.digits}"/>
                <Connect>
                  <Stream url="wss://${this.HOST}/voice/stream">
                    <Parameter name="business" value="${business}"/>
                    <Parameter name="goal" value="${goal}"/>
                  </Stream>
                </Connect>
              </Response>`;

                  this.logger.debug(
                    `🔄 [TOOL] Sending DTMF and reconnecting stream`,
                  );
                  await this.twilioClient
                    .calls(callSid)
                    .update({ twiml: reconnectTwiML });
                  this.logger.log(
                    `✅ [TOOL] DTMF sent: ${digits} and stream reconnected`,
                  );
                } else {
                  this.logger.warn(`⚠️ [TOOL] Unknown tool requested: ${name}`);
                  output = { ok: false, error: `Unknown tool: ${name}` };
                }
              } catch (e: any) {
                output = { ok: false, error: e?.message ?? 'tool failed' };
              }

              // Send the tool result back to the model
              sendOpenAI({
                type: 'conversation.item.create',
                item: {
                  type: 'function_call_output',
                  call_id: callId,
                  output: JSON.stringify(output),
                },
              });
            })();
          }

          if (response.type === 'response.output_audio.done') {
            // Model finished *generating* audio. Now wait for Twilio to *finish playing* it.
            if (pendingHangup && streamSid && !goodbyeMarkName) {
              goodbyeMarkName = `goodbye_${Date.now()}`;
              if (client.readyState === WebSocket.OPEN) {
                const markEvent = {
                  event: 'mark',
                  streamSid,
                  mark: { name: goodbyeMarkName },
                };
                client.send(JSON.stringify(markEvent));
                this.logger.log(`Sent goodbye mark: ${goodbyeMarkName}`);

                // Set timeout in case mark event never comes back
                if (hangupTimeout) clearTimeout(hangupTimeout);
                hangupTimeout = setTimeout(async () => {
                  if (pendingHangup && goodbyeMarkName) {
                    this.logger.warn(
                      `⏱️ Mark event timeout after 3s, executing hangup anyway`,
                    );
                    goodbyeMarkName = null;

                    try {
                      if (!callSid) throw new Error('No CallSid available');
                      await this.twilioClient
                        .calls(callSid)
                        .update({ status: 'completed' });
                      this.logger.log('Call completed via Twilio (timeout)');

                      const prisma = this.coldStartService.getPrismaClient();
                      const call = await prisma.call.findUnique({
                        where: { twilioCallSid: callSid },
                      });
                      if (call) {
                        await this.callStatusService.updateStatus(
                          call.id,
                          CallStatus.COMPLETED,
                          'Call ended by AI (timeout)',
                        );
                      }
                    } catch (e) {
                      this.logger.error('Failed to hang up call on timeout', e);
                    } finally {
                      pendingHangup = null;
                      hangupTimeout = null;
                    }
                  }
                }, 3000); // 3 second timeout
              }
            }
          }
        } catch (err) {
          this.logger.error(
            'Error parsing OpenAI message',
            err,
            'Raw message:',
            raw,
          );
        }
      });
    };

    // ---------- client events (Twilio/browser -> server) ----------

    client.on('message', async (raw: any) => {
      let data: any;
      try {
        const text =
          typeof raw === 'string'
            ? raw
            : Buffer.isBuffer(raw)
              ? raw.toString('utf8')
              : Buffer.from(raw as ArrayBuffer).toString('utf8');

        data = JSON.parse(text);
      } catch (e) {
        this.logger.error('Bad JSON from client', e);
        return;
      }
      try {
        if (!data || typeof data !== 'object') {
          this.logger.warn('Ignoring non-object message');
          return;
        }

        switch (data.event) {
          case 'start': {
            streamSid = data.start.streamSid;
            this.logger.debug(
              `🚀 [STEP 3.1] Incoming stream started: ${streamSid}`,
            );

            callSid = data.start?.callSid || '';
            business = data.start?.customParameters?.business || '';
            goal = data.start?.customParameters?.goal || '';
            this.logger.debug(
              `📋 [STEP 3.1] Stream params - CallSid: ${callSid}, Business: ${business}, Goal: ${goal}`,
            );

            // Update call status to IN_PROGRESS and cache call record
            this.logger.debug(
              `💾 [STEP 3.2] Caching call record and updating status`,
            );
            try {
              const prisma = this.coldStartService.getPrismaClient();
              cachedCall = await prisma.call.findUnique({
                where: { twilioCallSid: callSid },
                select: { id: true, businessName: true },
              });

              if (cachedCall) {
                this.logger.debug(
                  `✅ [STEP 3.2] Call record cached: ${cachedCall.id}`,
                );
                await this.callStatusService.updateStatus(
                  cachedCall.id,
                  CallStatus.IN_PROGRESS,
                  'WebSocket stream connected',
                );
                this.logger.debug(
                  `✅ [STEP 3.2] Call status updated to IN_PROGRESS`,
                );
              } else {
                this.logger.warn(
                  `⚠️ [STEP 3.2] No call record found for callSid: ${callSid}`,
                );
              }
            } catch (error) {
              this.logger.error(
                `❌ [STEP 3.2] Failed to update call status: ${error}`,
              );
            }

            this.logger.debug(`🤖 [STEP 3.3] Initializing OpenAI session`);
            const s = getOrCreateOpenAi(callSid, business, goal);
            openAiWs = s.openAiWs;
            transcript = s.transcript;
            this.logger.debug(
              `✅ [STEP 3.3] OpenAI session ready, transcript length: ${transcript.length}`,
            );

            this.logger.debug(`🔗 [STEP 3.4] Registering session clients`);
            const session = socketSessions.get(callSid);
            if (session) {
              session.client = client;
              session.streamSid = streamSid;
              this.logger.debug(
                `✅ [STEP 3.4] Session registered - CallSid: ${callSid}, StreamSid: ${streamSid}`,
              );
            } else {
              this.logger.warn(
                `⚠️ [STEP 3.4] No session found in socketSessions for callSid: ${callSid}`,
              );
            }

            this.logger.debug(`🎧 [STEP 3.5] Attaching OpenAI event handlers`);
            attachOpenAiHandlersIfNeeded(openAiWs, callSid);

            // Optional: send initial greeting ONCE per call (first time transcript is empty)
            if (transcript.length === 0) {
              this.logger.log(
                `👋 [STEP 3.6] Sending initial greeting (first connection)`,
              );
              sendOpenAI({
                type: 'conversation.item.create',
                item: {
                  type: 'message',
                  role: 'user',
                  content: [
                    {
                      type: 'input_text',
                      text: `Greet the user with "Hi! This is Stephanie from Adorable Healthcare's staffing team. Am I speaking with ${business}?"`,
                    },
                  ],
                },
              });
              sendOpenAI({ type: 'response.create' });
              this.logger.debug(
                `✅ [STEP 3.6] Initial greeting sent to OpenAI`,
              );
            } else {
              this.logger.debug(
                `🔄 [STEP 3.6] Skipping greeting - existing transcript (${transcript.length} entries)`,
              );
            }

            this.logger.log(
              `🎉 [STEP 3 SUCCESS] WebSocket stream fully initialized`,
            );
            break;
          }

          case 'media': {
            latestMediaTimeStamp = data.media.timestamp;
            lastFrameWallClock = Date.now();

            if (SHOW_TIMING_MATH)
              this.logger.debug(
                `🎵 [AUDIO] Received media timestamp: ${latestMediaTimeStamp}ms`,
              );

            // Direct pass-through: Twilio PCMU → OpenAI (audio/pcmu)
            const pcmuBase64 = data.media.payload; // Already base64 encoded PCMU

            // Log audio metrics occasionally
            if (Math.random() < 0.001) {
              // 0.1% of frames
              const pcmuBuffer = Buffer.from(pcmuBase64, 'base64');
              this.logger.debug(
                `🔊 [AUDIO] Direct pass-through: PCMU ${pcmuBuffer.length}B (no conversion)`,
              );
            }

            if (openAiWs && openAiWs.readyState === WebSocket.OPEN) {
              openAiWs.send(
                JSON.stringify({
                  type: 'input_audio_buffer.append',
                  audio: pcmuBase64, // Send PCMU directly to OpenAI
                }),
              );
            } else {
              // queue audio until socket is open
              pendingAudio.push(pcmuBase64);
              this.logger.debug(
                `📦 [AUDIO] Queued audio frame (OpenAI not ready), queue size: ${pendingAudio.length}`,
              );
            }
            break;
          }

          // mark is more or less like a handshake for events
          case 'mark': {
            if (markQueue.length > 0) markQueue.shift();
            // play the audio after the last frame has been confirmed
            const returned = data?.mark?.name;

            if (
              pendingHangup &&
              goodbyeMarkName &&
              returned === goodbyeMarkName
            ) {
              this.logger.log(
                `Goodbye audio drained (mark=${returned}). Hanging up.`,
              );

              goodbyeMarkName = null; // prevent double-fire
              if (hangupTimeout) clearTimeout(hangupTimeout); // Clear timeout since mark arrived

              void (async () => {
                try {
                  if (!callSid) throw new Error('No CallSid available');
                  await this.twilioClient
                    .calls(callSid)
                    .update({ status: 'completed' });
                  this.logger.log('Call completed via Twilio');

                  // Update call status to COMPLETED
                  const prisma = this.coldStartService.getPrismaClient();
                  const call = await prisma.call.findUnique({
                    where: { twilioCallSid: callSid },
                  });
                  if (call) {
                    await this.callStatusService.updateStatus(
                      call.id,
                      CallStatus.COMPLETED,
                      'Call ended by AI',
                    );
                  }
                } catch (e) {
                  this.logger.error('Failed to hang up call', e);
                } finally {
                  pendingHangup = null;
                }
              })();
            }
            break;
          }

          case 'dtmf': {
            const digit = data?.dtmf?.digit; // "0-9", "*", "#"
            const duration = data?.dtmf?.duration; // ms (optional)
            this.logger.log(`DTMF from user: ${digit} (${duration || '?'} ms)`);

            // Tell the model about it as a user event
            if (openAiWs && openAiWs.readyState === WebSocket.OPEN) {
              sendOpenAI({
                type: 'conversation.item.create',
                item: {
                  type: 'message',
                  role: 'user',
                  content: [
                    { type: 'input_text', text: `DTMF received: ${digit}` },
                  ],
                },
              });
            }
            break;
          }

          default: {
            this.logger.log(`Received non-media event: ${data.event}`);
            break;
          }
        }
      } catch (err) {
        this.logger.error('Error parsing client message', err);
      }
    });

    // Audio format constants - Both Twilio and OpenAI now use PCMU at 8kHz
    const TWILIO_SILENCE_FRAME = SILENCE_FRAMES.PCMU_8K; // PCMU silence for Twilio
    const OPENAI_SILENCE_FRAME = SILENCE_FRAMES.PCMU_8K; // PCMU silence for OpenAI
    const GAP_THRESHOLD = 300; // how long to wait before injecting frames (ms)
    const FRAME_INTERVAL = 40; // how often to inject after gap

    let injectingSilence = false;

    const silenceInterval = setInterval(() => {
      const gap = Date.now() - lastFrameWallClock;
      if (gap > GAP_THRESHOLD) {
        if (openAiWs && openAiWs.readyState === WebSocket.OPEN) {
          openAiWs.send(
            JSON.stringify({
              type: 'input_audio_buffer.append',
              audio: OPENAI_SILENCE_FRAME, // Use PCMU silence for OpenAI
            }),
          );
          if (!injectingSilence) {
            this.logger.debug('Started silence injection (PCMU 8kHz)');
            injectingSilence = true;
          }
        }
      } else {
        if (injectingSilence) {
          this.logger.debug('Stopped silence injection');
        }
        injectingSilence = false;
      }
    }, FRAME_INTERVAL);

    client.on('close', () => {
      // eslint-disable-next-line @typescript-eslint/no-floating-promises
      (async () => {
        this.logger.log(`🔌❌ [STEP 4] WebSocket client disconnected`);

        try {
          this.logger.debug(
            `⏰ [STEP 4.1] Cleaning up silence injection interval`,
          );
          clearInterval(silenceInterval);

          if (callSid) {
            this.logger.debug(
              `🧹 [STEP 4.2] Cleaning up session for callSid: ${callSid}`,
            );
            const s = socketSessions.get(callSid);
            if (s) {
              // Only clear the session if the session currently points at *this* client.
              // This avoids a race where a later/newer connection replaced session.client
              // and this old connection's close would otherwise wipe out the new client.
              if (s.client === client) {
                s.client = undefined;
                s.streamSid = undefined;
                this.logger.debug(
                  `✅ [STEP 4.2] Cleared session client for callSid ${callSid} (old client closed)`,
                );
              } else {
                this.logger.debug(
                  `⚠️ [STEP 4.2] Not clearing session client for callSid ${callSid} — points to a different client`,
                );
              }
            }
          }
        } catch (e) {
          this.logger.error(
            `❌ [STEP 4.2] Error cleaning up socketSessions: ${e}`,
          );
        }

        this.logger.log(
          `📋 [STEP 4.3] Final transcript (${transcript?.length || 0} entries):`,
        );
        if (transcript?.length > 0) {
          transcript.forEach((turn, i) => {
            this.logger.debug(
              `  ${i + 1}. [${turn.role}] ${turn.text.substring(0, 100)}${turn.text.length > 100 ? '...' : ''}`,
            );
          });
        }

        // Extract contacts first, then determine final call status based on success
        let contacts: any[] = [];
        let contactExtractionSuccessful = false;
        
        try {
          this.logger.debug(
            `👥 [STEP 4.4] Extracting contacts from transcript`,
          );
          const AGENT_NAME = 'Sarah';
          const AGENT_COMPANY = 'Adorable Healthcare';

          // filter and use USER speech for extraction; drop IVR echoes / DTMF notes
          const humanTurns = transcript.filter(
            (t) => t.role === 'user' && !/^DTMF received:/i.test(t.text),
          );
          this.logger.debug(
            `👥 [STEP 4.4] Filtered ${humanTurns.length} human turns from ${transcript.length} total`,
          );

          let extractedContacts = await getExtractedContact(humanTurns);
          this.logger.debug(
            `👥 [STEP 4.4] Extracted ${extractedContacts.length} raw contacts`,
          );

          // extra security filter to remove agent from contacts
          contacts = extractedContacts.filter((c) => {
            const n = (<string>c.name || '').toLowerCase();
            const comp = (<string>c.company || '').toLowerCase();
            return (
              !n.includes(AGENT_NAME.toLowerCase()) &&
              !comp.includes(AGENT_COMPANY.toLowerCase())
            );
          });

          this.logger.log(
            `👥 [STEP 4.4] Final contacts (${contacts.length}):`,
            contacts,
          );

          contactExtractionSuccessful = contacts.length > 0;

          // Save contacts to database using cached call
          if (contacts.length > 0 && cachedCall) {
            this.logger.debug(
              `💾 [STEP 4.4] Saving ${contacts.length} contacts to database`,
            );
            const prisma = this.coldStartService.getPrismaClient();
            await prisma.call.update({
              where: { id: cachedCall.id },
              data: { contacts },
            });
            this.logger.debug(`✅ [STEP 4.4] Contacts saved to database`);
          } else {
            this.logger.debug(
              `⏭️ [STEP 4.4] No contacts to save (${contacts.length} contacts, cached call: ${!!cachedCall})`,
            );
          }
        } catch (err) {
          this.logger.error(`❌ [STEP 4.4] Failed to extract contacts: ${err}`);
          contactExtractionSuccessful = false;
        }

        // Now determine final call status based on goal achievement
        try {
          if (cachedCall) {
            if (contactExtractionSuccessful) {
              this.logger.debug(`📊 [STEP 4.5] Goal achieved - updating call status to COMPLETED`);
              await this.callStatusService.updateStatus(
                cachedCall.id,
                CallStatus.COMPLETED,
                'Goal achieved - contacts extracted',
              );
              this.logger.debug(`✅ [STEP 4.5] Call status updated to COMPLETED`);
            } else {
              this.logger.debug(`📊 [STEP 4.5] Goal not achieved - updating call status to FAILED`);
              await this.callStatusService.updateStatus(
                cachedCall.id,
                CallStatus.FAILED,
                'Goal not achieved - no contacts extracted',
              );
              this.logger.debug(`✅ [STEP 4.5] Call status updated to FAILED`);
            }
          } else {
            this.logger.warn(
              `⚠️ [STEP 4.5] No cached call to update status for`,
            );
          }
        } catch (error) {
          this.logger.error(
            `❌ [STEP 4.5] Failed to update call status: ${error}`,
          );
        }

        try {
          this.logger.debug(`🗺️ [STEP 4.6] Saving IVR path`);
          const session = socketSessions.get(callSid);
          if (
            session?.ivrPath &&
            session.ivrPath.hops.length > 0 &&
            cachedCall
          ) {
            this.logger.log(
              `🗺️ [STEP 4.6] IVR path (${session.ivrPath.hops.length} hops):`,
              session.ivrPath,
            );

            await this.ivrLoggerService.logIvrPath(
              cachedCall.id,
              session.ivrPath,
            );
            this.logger.debug(`✅ [STEP 4.6] IVR path saved to database`);
          } else {
            this.logger.debug(
              `⏭️ [STEP 4.6] No IVR path to save (hops: ${session?.ivrPath?.hops?.length || 0}, cached call: ${!!cachedCall})`,
            );
          }
        } catch (err) {
          this.logger.error(`❌ [STEP 4.6] Failed to save IVR path: ${err}`);
        }

        this.logger.log(
          `🏁 [STEP 4 SUCCESS] Call cleanup completed for ${callSid}`,
        );
      })();
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  handleDisconnect(_client: WebSocket) {
    // per-connection cleanup is handled in handleConnection's close handler
    this.logger.debug('Client disconnected');
  }
}
