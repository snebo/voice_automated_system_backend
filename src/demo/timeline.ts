import {
  Goal,
  IvrEffect,
  IvrEvent,
  IvrState,
  getInitialState,
  isHumanDetected,
  reduce,
} from '../conv-engine/ivr';
import { Contact, DemoBusiness, MenuNode } from './scenarios';

export type DemoEvent = { atMs: number } & (
  | { type: 'status'; status: 'QUEUED' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILED'; note: string }
  | { type: 'turn'; role: 'IVR' | 'ASSISTANT' | 'HUMAN' | 'SYSTEM'; text: string }
  | { type: 'keypress'; digit: string; rule: string; score: number }
  | { type: 'contact'; contact: Contact }
);

/** Roughly how long it takes to say a line out loud. */
const speakingMs = (text: string) => 600 + text.length * 35;

/**
 * Plays a scripted call through the same menu reducer that live calls use,
 * so the key presses and scores come from the real matching logic.
 */
export function buildTimeline(business: DemoBusiness, goalName: string): DemoEvent[] {
  const goal: Goal = { target: goalName, synonyms: [] };
  const events: DemoEvent[] = [];
  let state: IvrState = getInitialState();
  let clock = 0;

  const step = (event: IvrEvent): IvrEffect[] => {
    const result = reduce(state, event, goal, clock);
    state = result.state;
    return result.effects;
  };
  const turn = (role: 'IVR' | 'ASSISTANT' | 'HUMAN' | 'SYSTEM', text: string) => {
    clock += speakingMs(text);
    events.push({ atMs: clock, type: 'turn', role, text });
  };
  const status = (
    value: 'QUEUED' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILED',
    note: string,
  ) => events.push({ atMs: clock, type: 'status', status: value, note });

  status('QUEUED', `Calling ${business.name}`);
  clock += 1500;
  status('IN_PROGRESS', 'Call answered');

  let node: MenuNode = business.menu;
  while ('prompt' in node) {
    turn('IVR', node.prompt);
    step({ kind: 'asr.final', text: node.prompt });
    clock += 600; // silence after the menu finishes
    step({ kind: 'timeout' });
    const press = step({ kind: 'timeout' }).find((e) => e.do === 'logStep');
    const next: MenuNode | undefined =
      press && node.options[String(press.step.inputValue).replace(/w/g, '')];
    if (!press || !next) {
      status('FAILED', `No menu option matched "${goalName}"`);
      return events;
    }
    events.push({
      atMs: clock,
      type: 'keypress',
      digit: String(press.step.inputValue).replace(/w/g, ''),
      rule: String(press.step.matchedRule),
      score: Number(press.step.decisionScore),
    });
    step({ kind: 'stream.restarted', streamSid: 'demo' });
    clock += 900;
    step({ kind: 'timeout' });
    node = next;
  }

  const { greeting, reply, contact } = node.desk;
  turn('HUMAN', greeting);
  if (isHumanDetected(greeting)) {
    step({ kind: 'human.detected' });
    events.push({ atMs: clock, type: 'turn', role: 'SYSTEM', text: 'A person answered. Leaving menu mode.' });
  }
  turn('ASSISTANT', `Hi, I'm an AI assistant calling to find the right ${goalName} contact. Could I have your name, email and extension?`);
  turn('HUMAN', reply);
  events.push({ atMs: clock, type: 'contact', contact });
  turn('ASSISTANT', `Thank you, ${contact.name.split(' ')[0]}. That is everything I needed. Goodbye.`);
  clock += 500;
  status('COMPLETED', 'Contact collected');
  return events;
}
