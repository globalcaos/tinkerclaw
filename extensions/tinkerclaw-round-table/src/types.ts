export interface DebateOptions {
  depth?: "quick" | "standard" | "deep";
  maxRounds?: number;
  roles?: string[];
}

export interface DebateResult {
  consensus: string;
  /** Only when the models voted. */
  confidence?: number;
  dissent: string[];
  /** Models that were down when the votes were taken. */
  didNotVote?: string[];
  actionItems: string[];
  diversityScore: number;
  rounds: DebateRound[];
}

export interface DebateRound {
  number: number;
  proposals: RoleProposal[];
  challenges: string[];
  resolution: string;
}

export interface RoleProposal {
  role: string;
  position: string;
  reasoning: string;
}
