export type AppMode = 'demo' | 'live';

/** Live calls cost money, so they have to be asked for by name. */
export const appMode = (): AppMode =>
  process.env.APP_MODE === 'live' ? 'live' : 'demo';
