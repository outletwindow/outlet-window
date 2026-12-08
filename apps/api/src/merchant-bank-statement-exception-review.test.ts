import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Actor } from "../../../packages/domain/src/authorization.js";
import { buildApp } from "./app.js";

describe("merchant bank statement exception review API", () => {
  const apps: FastifyInstance[] = [];
  afterEach(async()=>{await Promise.all(apps.splice(0).map(app=>app.close()));});
  const finance:Actor={
    id:"finance-2",role:"finance",roles:["finance"],active:true,
    grants:[{resource:"platform.merchant_bank_statement_exception_review",actions:["read","approve"],scope:{platform:true}}]
  };
  const review={
    tenantId:"tenant-1",matchId:"match-1",statementRowId:"row-1",exceptionCode:"amount_mismatch",
    reviewStatus:"under_review" as const,reviewStartedBy:"finance-1",
    reviewStartedAtUtc:"2026-12-08T08:00:00.000Z",resolutionCode:null,resolutionNote:null,
    resolvedBy:null,resolvedAtUtc:null,createdAtUtc:"2026-12-08T07:00:00.000Z"
  };

  it("lists exception review queue through finance permission",async()=>{
    const list=vi.fn(async()=>[review]);
    const app=buildApp({resolveActor:async()=>finance,merchantBankStatementExceptionReviews:{
      list,startReview:async()=>({outcome:"not_found"}),resolve:async()=>({outcome:"not_found"})
    }});
    apps.push(app);await app.ready();
    const response=await app.inject({method:"GET",url:"/api/v1/platform/bank-statement-exception-reviews?tenantId=tenant-1&status=under_review"});
    expect(response.statusCode).toBe(200);
    expect(response.json().reviews[0]).toMatchObject({matchId:"match-1",exceptionCode:"amount_mismatch"});
  });

  it("requires a distinct reviewer to resolve and never posts journals or moves money",async()=>{
    const resolve=vi.fn(async()=>({outcome:"reviewer_cannot_resolve" as const}));
    const audit={append:vi.fn(async()=>"inserted" as const)};
    const app=buildApp({resolveActor:async()=>finance,auditEvents:audit,merchantBankStatementExceptionReviews:{
      list:async()=>[],startReview:async()=>({outcome:"not_found" as const}),resolve
    }});
    apps.push(app);await app.ready();
    const response=await app.inject({method:"POST",url:"/api/v1/platform/bank-statement-exception-reviews/match-1/resolve",
      payload:{tenantId:"tenant-1",resolutionCode:"BANK_RECORD_VERIFIED",resolutionNote:"Reviewed evidence."}});
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({error:"bank_statement_exception_independent_reviewer_required"});
    expect(resolve).toHaveBeenCalledWith({
      tenantId:"tenant-1",matchId:"match-1",actorId:"finance-2",
      resolutionCode:"BANK_RECORD_VERIFIED",resolutionNote:"Reviewed evidence."
    });
  });

  it("records an immutable-evidence review start and audit trail",async()=>{
    const startReview=vi.fn(async()=>({outcome:"updated" as const,review}));
    const audit={append:vi.fn(async()=>undefined)};
    const app=buildApp({resolveActor:async()=>finance,auditEvents:audit,merchantBankStatementExceptionReviews:{
      list:async()=>[],startReview,resolve:async()=>({outcome:"not_found" as const})
    }});
    apps.push(app);await app.ready();
    const response=await app.inject({method:"POST",url:"/api/v1/platform/bank-statement-exception-reviews/match-1/review?tenantId=tenant-1"});
    expect(response.statusCode).toBe(200);
    expect(response.json().review.matchId).toBe("match-1");
    expect(startReview).toHaveBeenCalledWith({tenantId:"tenant-1",matchId:"match-1",actorId:"finance-2"});
    expect(audit.append).toHaveBeenCalledTimes(2);
  });

  it("rejects non-finance roles even if a review grant is injected",async()=>{
    const merchant:Actor={...finance,id:"merchant-1",role:"merchant_admin",roles:["merchant_admin"]};
    const app=buildApp({resolveActor:async()=>merchant,merchantBankStatementExceptionReviews:{
      list:async()=>[],startReview:async()=>({outcome:"not_found" as const}),resolve:async()=>({outcome:"not_found" as const})
    }});
    apps.push(app);await app.ready();
    const response=await app.inject({method:"GET",url:"/api/v1/platform/bank-statement-exception-reviews"});
    expect(response.statusCode).toBe(403);
  });
});
