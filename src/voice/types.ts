export interface GoalData {
  target: string;
  synonyms: string[];
}

export type GoalInput = string | GoalData;

export function normalizeGoal(
  goal: GoalInput | null | undefined,
): GoalData | null {
  if (!goal) return null;

  if (typeof goal === 'string') {
    return { target: goal, synonyms: [] };
  }

  return { target: goal.target, synonyms: goal.synonyms || [] };
}
