/* eslint-disable @typescript-eslint/no-unused-vars */
export function processConversation(input: any): string {
  return 'ok';
}

export function getConversationState(callSid: string): any {
  return { status: 'ok', callSid };
}

export function updateConversationState(callSid: string, update: any): string {
  return 'ok';
}
