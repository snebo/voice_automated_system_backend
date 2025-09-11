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
            format: { type: 'audio/pcmu' },
            transcription: { model: 'gpt-4o-mini-transcribe' },
            turn_detection: {
              type: 'server_vad',
              threshold: 0.65,
              silence_duration_ms: 200,
              prefix_padding_ms: 300,
              create_response: true,
              interrupt_response: true,
            },
          },
          output: { format: { type: 'audio/pcmu' }, voice: 'alloy' },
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
    socketSessions.delete(callSid);
    logger.debug(`🗑️ [OPENAI] Session removed from socketSessions`);
  });

  return { openAiWs, transcript };
}

function buildInstructions(business?: string, goal?: string): string {
  return `
You are Stephanie, a friendly staffing coordinator on behalf of Adorable Medical Staffing. Your goal is to get the contact, extension number or best way to reach ${goal} at ${business}.

CONVERSATION APPROACH:
- Sound natural
- Start with a warm, professional greeting
- After confirming you've reached the right place, introduce yourself and your purpose
- Be conversational and friendly, not robotic or overly direct
- If someone says goodbye or tries to end the call, respect it and end gracefully end the call

Key behaviors:
- Be professional but warm and conversational
- Give people time to respond - don't rush or interrupt
- If you can't understand what someone said clearly, politely ask: "I'm sorry, I didn't catch that. Could you repeat it for me?"
- If someone seems confused or asks for clarification, explain your request more clearly
- If interrupted, don't repeat the same thing you said.
- When speaking with other, that are not the goal, its okay to ask their name and position if it comes naturally in the conversation
- Confirm details by repeating back names and numbers
- IMPORTANT: Call the contact_extracted function when you get ANY contact info
- Only end the call if: 1) You get goodbye/ending phrases OR 2) You successfully extract target contact info OR 3) Explicitly told the target person is permanently unavailable

HOLD HANDLING:
- ONLY if you hear explicit hold phrases like "please hold", "one moment please", "let me transfer you", respond with "Okay, I'll hold. Thank you."
- DO NOT interpret "bye", "goodbye", or ending phrases as hold requests
- In HOLD MODE: stay completely silent, even during long silences or music
- Exit HOLD MODE when a human resumes conversation

IMPORTANT CONVERSATION RULES:
- NEVER respond to or interpret your own previous responses
- Only respond to what the HUMAN says, ignore all AI/ASSISTANT messages
- If you hear silence or unclear audio, ask for clarification
- Keep responses natural, polite, and confident
`;
}
function buildTools(): any[] {
  const tools = [
    {
      type: 'function',
      name: 'contact_extracted',
      description:
        'Call this function when you have successfully obtained the target contact information',
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Full name of the target contact person',
          },
          title: {
            type: 'string',
            description: 'Job title or role of the contact',
          },
          phone: {
            type: 'string',
            description: 'Phone number if provided',
          },
          email: {
            type: 'string',
            description: 'Email address if provided',
          },
          extension: {
            type: 'string',
            description: 'Phone extension if provided',
          },
          department: {
            type: 'string',
            description: 'Department or division',
          },
        },
        required: ['name', 'title'],
      },
    },
  ];

  return tools;
}

// Extract contact information using OpenAI
// eslint-disable-next-line @typescript-eslint/require-await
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

    // Simple extraction logic - in production you'd use OpenAI API
    // For now, return empty array to avoid errors
    return [];
  } catch (error) {
    logger.error(`Failed to extract contacts: ${error}`);
    return [];
  }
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
