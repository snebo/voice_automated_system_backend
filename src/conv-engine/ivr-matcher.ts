import { Goal } from './ivr';

export interface MatchResult {
  action: 'DTMF' | 'SPEAK' | null;
  value?: string;
  score: number;
  ruleKey?: string;
}

interface Rule {
  key: string;
  pattern: RegExp;
  action: 'DTMF' | 'SPEAK';
  extractValue: (match: RegExpMatchArray) => string;
  departmentKeywords?: string[];
}

const DTMF_RULES: Rule[] = [
  {
    key: 'admin_press',
    pattern: /for\s+(administration|admin)\s+press\s+(\d)/i,
    action: 'DTMF',
    extractValue: (match) => `w${match[2]}`,
    departmentKeywords: ['administration', 'admin'],
  },
  {
    key: 'billing_press',
    pattern: /for\s+(billing|accounts\s+payable|payments?)\s+press\s+(\d)/i,
    action: 'DTMF',
    extractValue: (match) => `w${match[2]}`,
    departmentKeywords: [
      'billing',
      'accounts',
      'payable',
      'payment',
      'payments',
    ],
  },
  {
    key: 'billing_press_alt',
    pattern: /press\s+(\d)\s+for\s+(billing|accounts\s+payable|payments?)/i,
    action: 'DTMF',
    extractValue: (match) => `w${match[1]}`,
    departmentKeywords: [
      'billing',
      'accounts',
      'payable',
      'payment',
      'payments',
    ],
  },
  {
    key: 'operator_press',
    pattern:
      /(for|to\s+reach)\s+(the\s+)?(operator|reception|receptionist)\s+press\s+(\d)/i,
    action: 'DTMF',
    extractValue: (match) => `w${match[4]}`,
    departmentKeywords: ['operator', 'reception', 'receptionist'],
  },
  {
    key: 'appointments_press',
    pattern: /for\s+(appointments?|scheduling)\s+press\s+(\d)/i,
    action: 'DTMF',
    extractValue: (match) => `w${match[2]}`,
    departmentKeywords: [
      'appointment',
      'appointments',
      'scheduling',
      'schedule',
    ],
  },
  {
    key: 'tech_support_press',
    pattern:
      /for\s+(technical\s+support|help\s+desk|it\s+support)\s+press\s+(\d)/i,
    action: 'DTMF',
    extractValue: (match) => `w${match[2]}`,
    departmentKeywords: ['technical', 'support', 'help', 'desk', 'it'],
  },
  {
    key: 'emergency_press',
    pattern: /for\s+(emergency|emergencies|urgent)\s+press\s+(\d)/i,
    action: 'DTMF',
    extractValue: (match) => `w${match[2]}`,
    departmentKeywords: ['emergency', 'emergencies', 'urgent'],
  },
  {
    key: 'pharmacy_press',
    pattern: /for\s+(pharmacy|prescriptions?|medication)\s+press\s+(\d)/i,
    action: 'DTMF',
    extractValue: (match) => `w${match[2]}`,
    departmentKeywords: [
      'pharmacy',
      'prescription',
      'prescriptions',
      'medication',
    ],
  },
  {
    key: 'medical_records_press',
    pattern:
      /for\s+(medical\s+records|records|health\s+information)\s+press\s+(\d)/i,
    action: 'DTMF',
    extractValue: (match) => `w${match[2]}`,
    departmentKeywords: ['medical', 'records', 'health', 'information'],
  },
  {
    key: 'press_digit_generic',
    pattern: /press\s+(\d)\s+(for|or\s+say)\s+([\w\s]+)/i,
    action: 'DTMF',
    extractValue: (match) => `w${match[1]}`,
    departmentKeywords: [],
  },
  {
    key: 'support_press',
    pattern: /for\s+(support|help|assistance)[,\s]*press\s+(\d)/i,
    action: 'DTMF',
    extractValue: (match) => `w${match[2]}`,
    departmentKeywords: ['support', 'help', 'assistance'],
  },
  {
    key: 'sales_press',
    pattern: /for\s+(sales|selling)[,\s]*press\s+(\d)/i,
    action: 'DTMF',
    extractValue: (match) => `w${match[2]}`,
    departmentKeywords: ['sales', 'selling'],
  },
  {
    key: 'press_zero_operator',
    pattern: /press\s+(0|zero)\s+for\s+(operator|assistance)/i,
    action: 'DTMF',
    extractValue: (match) => 'w0',
    departmentKeywords: ['operator', 'assistance'],
  },
  {
    key: 'press_pound',
    pattern: /press\s+(pound|#)\s+to\s+(continue|proceed)/i,
    action: 'DTMF',
    extractValue: () => 'w#',
    departmentKeywords: [],
  },
  {
    key: 'press_star',
    pattern: /press\s+(star|\*)\s+to\s+(return|go\s+back)/i,
    action: 'DTMF',
    extractValue: () => 'w*',
    departmentKeywords: [],
  },
];

const SPEECH_RULES: Rule[] = [
  {
    key: 'say_operator',
    pattern: /say\s+(operator|representative|agent)/i,
    action: 'SPEAK',
    extractValue: (match) => match[1].toLowerCase(),
    departmentKeywords: ['operator', 'representative', 'agent'],
  },
  {
    key: 'say_department',
    pattern: /say\s+the\s+name\s+of\s+the\s+department/i,
    action: 'SPEAK',
    extractValue: () => '',
    departmentKeywords: [],
  },
  {
    key: 'say_yes_no',
    pattern: /say\s+(yes|no)\s+to\s+(continue|proceed)/i,
    action: 'SPEAK',
    extractValue: (match) => match[1].toLowerCase(),
    departmentKeywords: [],
  },
];

const ALL_RULES = [...DTMF_RULES, ...SPEECH_RULES];

function calculateGoalScore(rule: Rule, goal?: Goal): number {
  if (!goal || !rule.departmentKeywords?.length) return 0.2;

  const targetLower = goal.target.toLowerCase();
  const allSynonyms = [goal.target, ...goal.synonyms].map((s) =>
    s.toLowerCase(),
  );

  if (rule.departmentKeywords.some((kw) => kw === targetLower)) {
    return 0.9;
  }

  if (
    rule.departmentKeywords.some((kw) =>
      allSynonyms.some((syn) => syn.includes(kw) || kw.includes(syn)),
    )
  ) {
    return 0.7;
  }

  const hasRelatedWord = rule.departmentKeywords.some((kw) =>
    allSynonyms.some((syn) => {
      const kwWords = kw.split(/\s+/);
      const synWords = syn.split(/\s+/);
      return kwWords.some((w1) => synWords.some((w2) => w1 === w2));
    }),
  );

  if (hasRelatedWord) {
    return 0.55;
  }

  return 0.3;
}

function findBestMatch(promptText: string, goal?: Goal): MatchResult {
  const matches: Array<MatchResult & { rule: Rule }> = [];

  for (const rule of ALL_RULES) {
    const match = promptText.match(rule.pattern);
    if (match) {
      const goalScore = calculateGoalScore(rule, goal);
      const value = rule.extractValue(match);

      matches.push({
        action: rule.action,
        value,
        score: goalScore,
        ruleKey: rule.key,
        rule,
      });
    }
  }

  if (matches.length === 0) {
    return { action: null, score: 0 };
  }

  matches.sort((a, b) => b.score - a.score);
  const best = matches[0];

  // Lower threshold when no goal, or accept higher scores with goal
  if (goal && best.score < 0.5) {
    return { action: null, score: best.score };
  } else if (!goal && best.score < 0.6) {
    return { action: null, score: best.score };
  }

  return {
    action: best.action,
    value: best.value,
    score: best.score,
    ruleKey: best.ruleKey,
  };
}

export function matchPrompt(promptText: string, goal?: Goal): MatchResult {
  const normalizedText = promptText.replace(/\s+/g, ' ').trim();

  // First try matching the full text
  const fullMatch = findBestMatch(normalizedText, goal);
  if (fullMatch.action && fullMatch.score >= 0.6) {
    return fullMatch;
  }

  // Then try individual sentences
  const sentences = normalizedText.split(/[.!?]+/).filter((s) => s.trim());

  let bestMatch: MatchResult = { action: null, score: 0 };

  for (const sentence of sentences) {
    const match = findBestMatch(sentence, goal);
    if (match.score > bestMatch.score) {
      bestMatch = match;
    }
  }

  // Also try comma-separated parts for multi-option prompts
  const parts = normalizedText.split(/,/).filter((s) => s.trim());
  for (const part of parts) {
    const match = findBestMatch(part, goal);
    if (match.score > bestMatch.score) {
      bestMatch = match;
    }
  }

  return bestMatch;
}

export function buildDigits(options: {
  waitMs?: number;
  digits: string;
  suffix?: string;
}): string {
  const { waitMs = 500, digits, suffix = '' } = options;
  const waitCount = Math.ceil(waitMs / 500);
  const waits = 'w'.repeat(waitCount);
  return `${waits}${digits}${suffix}`;
}
