import { randomUUID } from "node:crypto";
import type { PostgresPool } from "./postgres-iam-store.js";

export type MerchantPayoutBankStatementEvaluationResult = {
  matchId: string;
};

/**
 * Calls the database's immutable, tenant-scoped bank-statement evaluator.
 * Evaluation records evidence only: it does not change payout status or post journals.
 */
export class PostgresMerchantPayoutBankStatementMatcher {
  constructor(
    private readonly pool: PostgresPool,
    private readonly createId: () => string = randomUUID
  ) {}

  async evaluate(input: {
    tenantId: string;
    statementRowId: string;
    actorId: string;
  }): Promise<MerchantPayoutBankStatementEvaluationResult> {
    if (!/^[A-Za-z0-9._:-]{1,160}$/.test(input.tenantId) ||
        !/^[A-Za-z0-9._:-]{1,160}$/.test(input.statementRowId) ||
        !/^[A-Za-z0-9._:-]{1,160}$/.test(input.actorId)) {
      throw new Error("invalid_merchant_payout_bank_statement_evaluation");
    }

    const matchId = this.createId();
    if (!/^[A-Za-z0-9._:-]{1,160}$/.test(matchId)) {
      throw new Error("invalid_merchant_payout_bank_statement_match_id");
    }

    const result = await this.pool.query<{ match_id: string }>(
      "SELECT evaluate_merchant_payout_bank_statement_match($1,$2,$3,$4) AS match_id",
      [matchId, input.tenantId, input.statementRowId, input.actorId]
    );
    const savedMatchId = result.rows[0]?.match_id;
    if (!savedMatchId) throw new Error("merchant_payout_bank_statement_evaluation_returned_no_match");
    return { matchId: savedMatchId };
  }
}
