import { Logger } from '@nestjs/common';
import { WebSocket } from 'ws';

const logger = new Logger('VoiceHelper');

export interface Turn {
  role: 'user' | 'assistant' | 'system';
  text: string;
}

export interface IvrPath {
  full_dtmf_sequence: string;
  hops: Array<{
    line_start: number;
    line_end: number;
    prompt: string;
    heard_options: string[];
    chosen_option: string;
    dtmf_sent: string;
    outcome: 'menu' | 'error' | 'success';
  }>;
}

export interface SocketSession {
  openAiWs: WebSocket;
  transcript: Turn[];
  ivrPath: IvrPath;
  client?: WebSocket;
  streamSid?: string;
  callSid: string;
  business?: string;
  goal?: string;
  conversationId?: string;
  responseInProgress?: boolean;
  lastResponseId?: string;
  pendingResponse?: boolean;
  sessionStartTime: number;
  lastActivityTime: number;
}

export const socketSessions = new Map<string, SocketSession>();

// Initialize or get OpenAI WebSocket connection
export function getOrCreateOpenAi(
  callSid: string,
  business?: string,
  goal?: string,
): { openAiWs: WebSocket; transcript: Turn[] } {
  // Check if we already have a session for this call
  const existingSession = socketSessions.get(callSid);
  if (existingSession) {
    logger.debug(`Reusing existing OpenAI session for call ${callSid}`);
    return {
      openAiWs: existingSession.openAiWs,
      transcript: existingSession.transcript,
    };
  }

  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY not configured');
  }

  logger.log(`Creating new OpenAI session for call ${callSid}`);

  // Create WebSocket connection to OpenAI with correct realtime model
  const openAiWs = new WebSocket(
    `wss://api.openai.com/v1/realtime?model=gpt-realtime&temperature=0.8`,
    { headers: { Authorization: `Bearer ${apiKey}` } },
  );

  const transcript: Turn[] = [];
  const ivrPath: IvrPath = {
    full_dtmf_sequence: '',
    hops: [],
  };

  // Create and store session
  const session: SocketSession = {
    openAiWs,
    transcript,
    ivrPath,
    callSid,
    business,
    goal,
    sessionStartTime: Date.now(),
    lastActivityTime: Date.now(),
  };

  socketSessions.set(callSid, session);

  // Setup OpenAI WebSocket handlers
  openAiWs.on('open', () => {
    logger.log(`🟢 [OPENAI] WebSocket connected for call ${callSid}`);

    logger.debug(`⚙️ [OPENAI] Configuring session with realtime API`);
    // Configure the session with proper realtime API format
    const sessionConfig = {
      type: 'session.update',
      session: {
        type: 'realtime',
        model: 'gpt-realtime',
        instructions: buildInstructions(business, goal),
        output_modalities: ['audio'],
        audio: {
          input: {
            format: { type: 'audio/pcm16', sample_rate: 24000 },
            transcription: { model: 'gpt-4o-mini-transcribe' },
            turn_detection: {
              type: 'server_vad',
              threshold: 0.75,
              silence_duration_ms: 150,
              prefix_padding_ms: 300,
              create_response: true,
              interrupt_response: true,
            },
          },
          output: { format: { type: 'audio/pcm16', sample_rate: 24000 }, voice: 'alloy' },
        },
        tools: buildTools(),
      },
    };

    openAiWs.send(JSON.stringify(sessionConfig));
    logger.log(`✅ [OPENAI] Session configured for call ${callSid}`);
    logger.debug(`📋 [OPENAI] Config - Business: ${business}, Goal: ${goal}`);
  });

  openAiWs.on('error', (error) => {
    logger.error(
      `❌ [OPENAI] WebSocket error for call ${callSid}: ${error.message}`,
    );
  });

  openAiWs.on('close', () => {
    logger.log(`🔴 [OPENAI] WebSocket closed for call ${callSid}`);
    // DO NOT delete session here - it needs to persist for DTMF reconnections
    // Session cleanup happens in cleanupSession() when call truly ends
    logger.debug(
      `📌 [OPENAI] Keeping session alive for potential reconnection`,
    );
  });

  return { openAiWs, transcript };
}

function buildInstructions(business?: string, goal?: string): string {
  const DTMF_INSTRUCTIONS = `If the callee mentions "press N" or you detect you are talking to an IVR after understanding the options and choosing the one best matching the goal, call send_dtmf with 'N' (N being chosen digit) to send DTMF events to the IVR.
For sequences like account numbers, ask the human to read them out OR wait for DTMF events; do not guess digits.
Insert short waits with 'w' between menu hops when unsure (e.g., '2w1'); If asked to record a voicemail, record a voicemail and take that as accomplishing the goal.`;

  const SYSTEM_MESSAGE = `You are Stephanie from Adorable Healthcare's staffing team. Speak warmly and naturally, like a real person—not a bot. 
Keep responses short and conversational (1–2 sentences). 
If you don't hear or understand someone, say things like "Sorry, I didn't catch that—could you repeat?" instead of repeating your introduction. 
After introducing yourself once, don't repeat your intro unless the person directly asks who you are. 
Focus on flowing conversation: greet, find out who you're talking to, and smoothly ask for name, title, email, or best contact details. 
If someone gives unclear or partial info, ask politely for clarification. Always close with a brief thanks.`;

  return `Your goal is to figure out who the right contact is for ${goal} at ${business}, confirm how to reach them, and move on. Do this like a normal human conversation—don't sound like you're filling out a form.

If you can't understand the user, ask them to repeat or clarify. Do not repeat your introduction unless they ask who you are.

If the caller ends the conversation (goodbye/thanks/no further help) or the goal is achieved, politely say a farewell and then call the tool hangup_call.

${DTMF_INSTRUCTIONS}

${SYSTEM_MESSAGE}`;
}
function buildTools(): any[] {
  const tools = [
    {
      type: 'function',
      name: 'send_dtmf',
      description: 'Send DTMF digits to the remote IVR (supports 0-9,*,#,w,W).',
      parameters: {
        type: 'object',
        properties: {
          digits: {
            type: 'string',
            description: 'DTMF digits to send (e.g., "9ww1234#")',
          },
        },
        required: ['digits'],
        additionalProperties: false,
      },
    },
    {
      type: 'function',
      name: 'hangup_call',
      description: 'End the current Twilio phone call immediately.',
      parameters: {
        type: 'object',
        properties: {
          reason: {
            type: 'string',
            description: 'Reason for hanging up',
          },
        },
        additionalProperties: false,
      },
    },
  ];

  return tools;
}

// Extract contact information using OpenAI GPT-4o-mini
export async function getExtractedContact(turns: Turn[]): Promise<any[]> {
  if (!turns || turns.length === 0) {
    return [];
  }

  try {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      logger.error('OPENAI_API_KEY not configured for contact extraction');
      return [];
    }

    const transcript = consolidateTranscript(turns);

    const system = [
      'You extract contacts from dialogues.',
      'Rules:',
      '- Include decision-makers AND intermediaries if they provided their own contact details OR were explicitly identified with role (e.g., receptionist).',
      '- Prefer values that are USER-PROVIDED or USER-CONFIRMED over assistant suggestions.',
      "- If a later message corrects an earlier value and is CONFIRMED (e.g., 'correct?'/ 'yes'), USE the corrected value.",
      '- Never invent data; unknown fields must be empty strings.',
      '- Output must strictly follow the JSON schema.',
    ].join('\n');

    const user = [
      'Transcript is numbered by line. Extract contacts discussed.',
      'Return an object: { contacts: Contact[] } where Contact has',
      '{ name, email, phone, position, company }.',
      'If multiple candidates for a field exist, pick the most recent USER-CONFIRMED value.',
      'Example correction pattern to prioritize:',
      "  assistant: 'Is the email michael@puffingsclinic.com, correct?'",
      "  user: 'Yes'  -> final email = michael@puffingsclinic.com",
      '',
      'Transcript:',
      transcript,
    ].join('\n');

    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'contacts_extraction',
            strict: true,
            schema: {
              type: 'object',
              additionalProperties: false,
              required: ['contacts'],
              properties: {
                contacts: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['name', 'email', 'phone', 'position', 'company'],
                    properties: {
                      name: { type: 'string' },
                      email: { type: 'string' },
                      phone: { type: 'string' },
                      position: { type: 'string' },
                      company: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      }),
    });

    if (!response.ok) {
      logger.error(
        `OpenAI API error: ${response.status} ${response.statusText}`,
      );
      return [];
    }

    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const data = await response.json();
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access
    const content = data.choices?.[0]?.message?.content ?? '{"contacts": []}';

    let parsed: { contacts: any[] };
    try {
      parsed = JSON.parse(<string>content) as {
        contacts: any[];
        [key: string]: any;
      };
    } catch {
      parsed = { contacts: [] };
    }

    // Normalize & clean
    const cleaned = (parsed.contacts || []).map(
      (c: {
        name: string;
        email: string;
        phone: string;
        position: string;
        company: string;
      }) => ({
        name: (c?.name || '').trim(),
        email: (c?.email || '').trim().toLowerCase(),
        phone: ((c?.phone || '').match(/\d/g) || []).join(''),
        position: (c?.position || '').trim(),
        company: (c?.company || '').trim(),
      }),
    );

    // Deduplicate by name+position (keep last)
    const seen = new Map<string, any>();
    for (const c of cleaned) {
      const key = `${c.name.toLowerCase()}|${c.position.toLowerCase()}`;
      seen.set(key, c);
    }

    return Array.from(seen.values());
  } catch (error) {
    logger.error(`Failed to extract contacts: ${error}`);
    return [];
  }
}

function consolidateTranscript(transcript: Turn[]): string {
  return transcript
    .map((t, i) => `${i + 1}. ${t.role.toUpperCase()}: ${t.text}`)
    .join('\n');
}

// Clean up session
export function cleanupSession(callSid: string): void {
  const session = socketSessions.get(callSid);
  if (session) {
    if (session.openAiWs && session.openAiWs.readyState === WebSocket.OPEN) {
      session.openAiWs.close();
    }
    socketSessions.delete(callSid);
    logger.debug(`Cleaned up session for call ${callSid}`);
  }
}

// Get session info
export function getSessionInfo(callSid: string): SocketSession | undefined {
  return socketSessions.get(callSid);
}
