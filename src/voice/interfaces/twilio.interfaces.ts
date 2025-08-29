export interface TwilioStartEvent {
  event: 'start';
  sequenceNumber: string;
  start: {
    streamSid: string;
    accountSid: string;
    callSid: string;
    tracks: string[];
    mediaFormat: {
      encoding: 'audio/x-mulaw';
      sampleRate: 8000;
      channels: 1;
    };
  };
}

export interface TwilioMediaEvent {
  event: 'media';
  sequenceNumber: string;
  streamSid: string;
  media: {
    track: 'inbound' | 'outbound';
    chunk: string;
    timestamp: string;
    payload: string; // base64 encoded μ-law audio
  };
}

export interface TwilioStopEvent {
  event: 'stop';
  sequenceNumber: string;
  streamSid: string;
  stop: {
    accountSid: string;
    callSid: string;
  };
}

export interface TwilioMediaOutEvent {
  event: 'media';
  streamSid: string;
  media: {
    payload: string; // base64 encoded μ-law audio
  };
}

export interface TwilioClearEvent {
  event: 'clear';
  streamSid: string;
}

export interface TwilioMarkEvent {
  event: 'mark';
  streamSid: string;
  mark: {
    name: string;
  };
}

export type TwilioInboundEvent =
  | TwilioStartEvent
  | TwilioMediaEvent
  | TwilioStopEvent;
export type TwilioOutboundEvent =
  | TwilioMediaOutEvent
  | TwilioClearEvent
  | TwilioMarkEvent;
