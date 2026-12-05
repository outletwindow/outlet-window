import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildPostgresApp } from "./postgres-app.js";
import type { PostgresPool } from "../../../packages/domain/src/postgres-iam-store.js";

describe("PostgreSQL API readiness migration gate", () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    await Promise.all(apps.splice(0).map(app => app.close()));
  });

  function poolMissingMigration(missing: string): PostgresPool {
    return {
      async query<Row>(sql: string, values?: readonly unknown[]) {
        if (sql.includes("SELECT version FROM schema_migrations")) {
          const required = values?.[0] as string[];
          const rows = required
            .filter(version => version !== missing)
            .map(version => ({ version })) as Row[];
          return { rows, rowCount: rows.length };
        }
        return { rows: [] as Row[], rowCount: 0 };
      },
      async connect() {
        throw new Error("unexpected_database_client_request");
      }
    } as unknown as PostgresPool;
  }

  it.each([
    "0024_merchant_order_item_preparation_checks",
    "0025_immutable_preparation_check_evidence",
    "0026_block_preparation_evidence_truncate",
    "0027_verified_order_payment_captures",
    "0031_positive_verified_payment_capture",
    "0037_order_item_catalog_variant_scope",
    "0041_branch_inventory_snapshot_watermark",
    "0042_branch_inventory_reconciliation_alerts",
    "0043_merchant_inventory_provider_branch_scopes",
    "0044_external_inventory_reservation_evidence",
    "0045_checkout_recovery_suborder_scope",
    "0046_checkout_recovery_reservation_scope",
    "0047_checkout_recovery_reservation_error_codes",
    "0048_suborder_delivery_quote_snapshots",
    "0049_double_entry_financial_journal",
    "0050_merchant_settlement_batches",
    "0051_inventory_provider_reservation_release_intents",
    "0052_payment_adjustment_provider_binding",
    "0062_moyasar_single_refund_per_payment",
    "0063_courier_delivery_tasks",
    "0065_courier_dispatch_offers",
    "0067_courier_profiles_and_dispatch_eligibility",
    "0071_merchant_settlement_dual_control",
    "0072_merchant_settlement_policy_account_mappings",
    "0073_atomic_merchant_settlement_accounting_posting",
    "0074_merchant_payout_intents_and_dual_control",
    "0075_merchant_payout_provider_outbox",
    "0076_confirmed_merchant_payout_reconciliation",
    "0077_merchant_payout_provider_entity_mapping",
    "0078_bind_payout_destinations_to_provider_entities",
    "0079_merchant_payout_destination_dual_control",
    "0080_merchant_payout_destination_revocation_attribution",
    "0081_require_verified_event_for_payout_confirmation",
    "0082_verified_merchant_payout_exception_cases",
    "0083_merchant_payout_exception_dual_control",
    "0084_merchant_payout_bank_statement_evidence",
    "0085_merchant_payout_bank_statement_matching",
    "0086_serialize_merchant_payout_bank_statement_matching",
    "0087_merchant_payout_destination_approval_immutability"
  ])("keeps the API unready when migration %s is missing", async missing => {
    const app = buildPostgresApp({
      pool: poolMissingMigration(missing),
      digestToken: async value => value,
      grantsForAssignments: () => []
    });
    apps.push(app);
    await app.ready();

    const response = await app.inject({ method: "GET", url: "/ready" });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      status: "not_ready",
      checks: { process: "ok", database: "unavailable" }
    });
  });
});
