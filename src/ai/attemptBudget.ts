/** One bounded provider-attempt budget per task, shared by every retry layer. */
export class AttemptBudgetExceededError extends Error {
  readonly code = 'PROVIDER_ATTEMPT_BUDGET_EXCEEDED';
  constructor(readonly limit: number) {
    super(`Provider attempt budget exceeded (${limit} attempts for this task).`);
    this.name = 'AttemptBudgetExceededError';
  }
}

export class AttemptBudget {
  used = 0;
  constructor(readonly limit: number = 25) {}
  /** Claims one attempt or throws; every HTTP dispatch must claim first. */
  claim(): number {
    if (this.used >= this.limit) throw new AttemptBudgetExceededError(this.limit);
    return ++this.used;
  }
  get remaining(): number {
    return Math.max(0, this.limit - this.used);
  }
}
