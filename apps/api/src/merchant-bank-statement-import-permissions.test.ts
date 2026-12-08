import { describe, expect, it } from "vitest";
import { grantsForAssignments } from "./permissions.js";
import type { RoleAssignment } from "../../../packages/domain/src/identity.js";

function assignment(role: RoleAssignment["role"]): RoleAssignment {
  return {id:"assignment-1",principalId:"principal-1",role,scope:{},active:true,
    validFrom:"2026-01-01T00:00:00.000Z",assignedBy:"platform-admin"};
}

describe("merchant bank statement import grants",()=>{
  it("grants import only to finance and platform administrators or owners",()=>{
    for(const role of ["finance","platform_admin","platform_owner"] as const) {
      expect(grantsForAssignments([assignment(role)])).toContainEqual({
        resource:"platform.merchant_bank_statement_import",actions:["read","create"],scope:{platform:true}
      });
    }
    for(const role of ["operations","merchant_owner","merchant_admin","branch_manager","merchant_employee"] as const) {
      expect(grantsForAssignments([assignment(role)]).some(grant=>
        grant.resource==="platform.merchant_bank_statement_import"
      )).toBe(false);
    }
  });
});
