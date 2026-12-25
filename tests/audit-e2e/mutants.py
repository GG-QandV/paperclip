import subprocess, sys, re, pathlib
RC="src/services/heartbeat/run-completion.ts"; WB="src/services/native-runtime/native-workspace-best-effort.ts"
Q="src/services/heartbeat/queue.ts"; R="src/services/routines.ts"
F1="src/__tests__/audit-f1"; F2="src/services/native-runtime/native-run-finalizer-telemetry.test.ts"
F3="src/__tests__/audit-f3"; F4="src/__tests__/audit-f4"; F5="src/__tests__/audit-f5"
F2T="unsafe workspace export|AUDIT-F2"
M=[
 # id, kind, what, file, old, new, test, filter
 ("F1-fix-retry","fix","повторить addComment один раз",RC,
  "const comment = await measureRunPhase(\"response.add_comment\", () => issuesSvc.addComment(\n            issueId!,\n            resolved.text!,\n            { agentId: agent.id, runId: livenessRun.id },\n            { authorizationReason: presentationAuthorizationReason, completionReply: true },\n          ));",
  "const publish = () => issuesSvc.addComment(issueId!, resolved.text!, { agentId: agent.id, runId: livenessRun.id },\n            { authorizationReason: presentationAuthorizationReason, completionReply: true });\n          const comment = await measureRunPhase(\"response.add_comment\", () => publish().catch(() => publish()));",F1,None),
 ("F1-fix-log","fix","писать ошибку публикации в журнал сервера",RC,
  "      } catch (err) {\n        await onLog(\n          \"stderr\",\n          `[paperclip] Failed to resolve run presentation:",
  "      } catch (err) {\n        logger.warn({ err, runId: livenessRun.id }, \"failed to resolve run presentation\");\n        await onLog(\n          \"stderr\",\n          `[paperclip] Failed to resolve run presentation:",F1,None),
 ("F1-break-publish","break","никогда не публиковать ответ",RC,
  "presentationDecision.commentAction === \"create\" &&\n          resolved.text\n","presentationDecision.commentAction === \"create\" &&\n          resolved.text && false\n",F1,None),
 ("F1-break-skipflag","break","инвертировать skipIssueComment",RC,"          !skipRunIssueComment &&\n","          skipRunIssueComment &&\n",F1,None),
 ("F2-fix-notice","fix","писать сообщение о пропуске в задачу",WB,
  "    return undefined;\n  }\n}",
  "    const [r] = await input.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, input.runId));\n    const { issueComments } = await import(\"@paperclipai/db\");\n    const issueId = (r?.contextSnapshot as { issueId?: string } | null)?.issueId;\n    if (r && issueId) await input.db.insert(issueComments).values({ companyId: r.companyId, issueId, authorType: \"system\", body: \"Workspace export omitted\" });\n    return undefined;\n  }\n}",F2,F2T),
 ("F2-break-level","break","поднять уровень события до warn",WB,"level: \"info\",","level: \"warn\",",F2,F2T),
 ("F2-break-classify","break","инвертировать проверку кода ошибки",WB,"!== \"restore_unsafe_archive\"","=== \"restore_unsafe_archive\"",F2,F2T),
 ("F2-break-owner","break","убрать проверку владения",WB,"    await input.assertOwnership?.();\n","",F2,F2T),
 ("F3-fix-defer","fix","неизвестную ошибку откладывать, как 4xx",Q,"          if (!isDeferrableClaimRejection(err)) throw err;\n","",F3,None),
 ("F3-break-4xx","break","бросать и на 4xx",Q,"          if (!isDeferrableClaimRejection(err)) throw err;\n","          throw err;\n",F3,None),
 ('F3-break-skip', 'break', 'после 4xx прекращать проход',Q,'          noteDeclinedAgedClaim(candidate, err.message);\n          backOffClaim(candidate, dispatcher.personRun(candidate), await resolveBackoffTaskStamp(candidate, taskStamp));\n          continue;\n','          noteDeclinedAgedClaim(candidate, err.message);\n          backOffClaim(candidate, dispatcher.personRun(candidate), await resolveBackoffTaskStamp(candidate, taskStamp));\n          break;\n',F3,None),
 ('F3-break-nobackoff', 'break', 'не ставить отсрочку',Q,'          noteDeclinedAgedClaim(candidate, err.message);\n          backOffClaim(candidate, dispatcher.personRun(candidate), await resolveBackoffTaskStamp(candidate, taskStamp));\n','          noteDeclinedAgedClaim(candidate, err.message);\n',F3,None),
 ("F4-fix-restore","fix","при сбое вернуть прежний nextRunAt",R,
  "          await dispatchRoutineRun({\n            routine: row.routine,\n            trigger: row.trigger,\n            source: \"schedule\",\n            nextRunAtOverride: claimedNextRunAt,\n          });",
  "          await dispatchRoutineRun({\n            routine: row.routine,\n            trigger: row.trigger,\n            source: \"schedule\",\n            nextRunAtOverride: claimedNextRunAt,\n          }).catch(async (error) => {\n            await db.update(routineTriggers).set({ nextRunAt: row.trigger.nextRunAt }).where(eq(routineTriggers.id, row.trigger.id));\n            throw error;\n          });",F4,None),
 ("F4-break-nodispatch","break","сдвигать время, но не запускать",R,"        for (let i = 0; i < runCount; i += 1) {\n","        for (let i = 0; i < 0; i += 1) {\n",F4,None),
 ("F4-break-catchup","break","догонять только один запуск",R,"        for (let i = 0; i < runCount; i += 1) {\n","        for (let i = 0; i < 1; i += 1) {\n",F4,None),
 ("F5-fix-lock","fix","блокировать строку и сверять статус перед слиянием",Q,
  "      const mergedRun = await db\n        .update(heartbeatRuns)\n        .set({\n          contextSnapshot: mergedContextSnapshot,\n          updatedAt: new Date(),\n        })\n        .where(eq(heartbeatRuns.id, coalescedTargetRun.id))\n        .returning()\n        .then((rows) => rows[0] ?? coalescedTargetRun);\n",
  "      void mergedContextSnapshot;\n      const mergedRun = await db.transaction(async (tx) => {\n        const [fresh] = await tx.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, coalescedTargetRun.id)).for(\"update\");\n        if (!fresh || fresh.status !== coalescedTargetRun.status) return null;\n        const [row] = await tx.update(heartbeatRuns).set({ updatedAt: new Date(),\n          contextSnapshot: mergeCoalescedContextSnapshot(fresh.contextSnapshot, enrichedContextSnapshot, { preserveExistingInteractionContinuation: true }) })\n          .where(eq(heartbeatRuns.id, fresh.id)).returning();\n        return row!;\n      });\n      if (!mergedRun) return enqueueWakeup(agentId, opts, executionWaitRequestId, savedInteractionOrigin);\n",F5,None),
 ("F5-break-dropnew","break","не добавлять новые данные в запуск",Q,"          contextSnapshot: mergedContextSnapshot,\n          updatedAt: new Date(),","          contextSnapshot: coalescedTargetRun.contextSnapshot,\n          updatedAt: new Date(),",F5,None),
 ("F5-break-receipt","break","квитанция не coalesced",Q,"        status: \"coalesced\",\n        coalescedCount: 1,\n        requestedByActorType: opts.requestedByActorType ?? null,\n        requestedByActorId: opts.requestedByActorId ?? null,\n        idempotencyKey: opts.idempotencyKey ?? null,\n        runId: mergedRun.id,","        status: \"queued\",\n        coalescedCount: 1,\n        requestedByActorType: opts.requestedByActorType ?? null,\n        requestedByActorId: opts.requestedByActorId ?? null,\n        idempotencyKey: opts.idempotencyKey ?? null,\n        runId: mergedRun.id,",F5,None),
]
def run(test,flt):
    cmd=["timeout","600","npx","vitest","run",test]+(["-t",flt] if flt else [])
    out=subprocess.run(cmd,capture_output=True,text=True).stdout
    out=re.sub(r"\x1b\[[0-9;]*m","",out)
    failed=[l.strip()[2:] for l in out.splitlines() if l.strip().startswith("×")]
    summary=next((l.strip() for l in out.splitlines() if re.match(r"\s*Tests\s",l)),"NO SUMMARY")
    return set(re.sub(r"\s+\d+ms$","",f) for f in failed), summary
only=sys.argv[1:]
base={}
for mid,kind,what,f,old,new,test,flt in M:
    if only and not any(mid.startswith(o) for o in only): continue
    if test not in base: base[test]=run(test,flt); print("BASE",test.split('/')[-1],base[test][1],flush=True)
    p=pathlib.Path(f); src=p.read_text()
    n=src.count(old)
    if n!=1: print(mid,"SKIP: matches",n,flush=True); continue
    try:
        p.write_text(src.replace(old,new))
        failed,summary=run(test,flt)
    finally:
        p.write_text(src)
    red=failed-base[test][0]; green=base[test][0]-failed
    verdict=("FIXES" if green and not red else "NOT-FIXED") if kind=="fix" else ("KILLED" if red else "SURVIVED")
    print(f"{mid} [{what}] -> {verdict} | {summary} | newly red: {sorted(red)} | turned green: {sorted(green)}",flush=True)
