# Audit Loop per Fitur — 2026-12-09

Status: audit, belum diperbaiki. Fokus: **cara loop bekerja di tiap fitur**, satu per satu.
Kriteria tiap kartu: titik masuk, jenis loop, kondisi berhenti, batas keras, blocking await, cancellation, verdict.

Verdict:
- **BOUNDED** — ada batas keras yang tidak bergantung pada keberhasilan operasi.
- **WEAKLY BOUNDED** — batas ada, tetapi bergantung pada akuntansi/policy yang bisa gagal.
- **UNBOUNDED** — tidak ada batas keras; hanya berhenti bila kondisi eksternal berubah.

Ringkasan: 3 loop berisiko tinggi (autonomous epoch, TUI activity clock, RAG startup), 6 weakly bounded, sisanya bounded. Dua loop punya "batas yang bisa diakali" oleh kegagalan yang justru ingin dicegah.

---

## 1. Model / Agent Turn Loop
- Entry: `vendor/minicore/src/core/loop.ts` `run` turn.
- Kind: step loop (provider call → tool batch → next step).
- Stop: respons teks final (`368-383`), throw `max_steps_exceeded` (`102`), abort.
- Hard bound: `maxSteps` (host bisa eskalasi).
- Blocking: `for await` provider stream; tool batch.
- Cancel: `signal` dicek di awal stream (`265`) dan setelah stream (`299`).
- Verdict: **BOUNDED**, tapi lihat C1 audit mendalam: step terakhir untuk tool bisa menutup turn tanpa teks penutup.

## 2. Provider Retry Loop
- Entry: `vendor/minicore/src/core/loop.ts:251` `while (true)`.
- Kind: retry attempt.
- Stop: `action === null` break, atau throw.
- Hard bound: `maxProviderRetries = 3` hanya di `defaultRecoveryPolicy` (`recovery.ts:22`).
- Blocking: `provider.stream` + `delay(action.delayMs, signal)`.
- Cancel: `signal.aborted`.
- Verdict: **WEAKLY BOUNDED** — `s.recovery` injectable; `force_compact_and_retry` sengaja dikecualikan dan hanya dijaga boolean `compactedForRecovery` (`340,350`). Policy yang selalu `retry` membuat loop tak berujung.

## 3. Tool Executor Batch Loop
- Entry: `src/policy/executor.ts:299` worker loop; `:335-347` rantai `drained`.
- Kind: parallel batch + write/file lock.
- Stop: `cursor >= calls.length`; tiap worker berhenti saat kursor habis.
- Hard bound: worker = `min(concurrency, calls.length)`; write lock antre.
- Blocking: `acquireWrite()`/`acquireFileLock()`; eksekusi tool.
- Cancel: caller race `running` vs `cancelled` (`355`).
- Verdict: **BOUNDED untuk iterasi, tetapi `drained` bisa menggantung** — satu tool yang tak pernah settle membuat semua batch berikutnya antre selamanya (audit mendalam C2).

## 4. Compaction Loop
### 4a. Microcompaction
- Entry: `src/policy/compaction.ts` micro path.
- Kind: pass atas pesan sampai target token.
- Stop: target tercapai / tidak ada kandidat.
- Hard bound: ukuran target + estimator.
- Verdict: **BOUNDED**.
### 4b. LLM summary retry
- Entry: `compaction.ts:816` `for (let round = 0; ; round++)`.
- Kind: retry sampai ringkasan valid.
- Stop: `compactWithLlm` sukses (`825`), throw permanen/quota, atau `planRecovery` mengembalikan non-retry (`863`).
- Hard bound: **tidak ada penghitung round**; hanya anggaran `recoveryBudgetMs` (`812-814`) + `attemptQuota`/`stallRetryCap` dari profil.
- Blocking: LLM call + `sleepAbortable`.
- Cancel: `signal.aborted` (`828`), timer per round (`818-821`).
- Verdict: **WEAKLY BOUNDED** — jika akuntansi `recoveryState` gagal maju, `round` tak pernah dibatasi. Timer hanya membatasi satu round (120s), bukan total.

## 5. Autonomous Epoch Loop
- Entry: `cli/index.ts:835`, `cli/commands/exec.ts:372`, `cli/commands/daemon.ts:789`, `cli/tui.ts` variant.
- Kind: epoch (satu turn penuh per iterasi).
- Stop: turn sukses (`err === null`), error non-step-limit, abort, `canStartNextEpoch` gate, `rec.stopped`.
- Hard bound: `maxEpochs` opsional (tanpa nilai → `Infinity`, `autonomous-loop.ts:91-96`; daemon `for (let i=0;;i++)`), **tetapi circuit breaker progres aktif**: default `maxNoProgress = 5` (`autonomous-loop.ts:12,109-114`), `consecutiveNoProgress >= maxNoProgress` → tolak epoch baru (`:169-175`). Semua driver mencatat step-limit sebagai `progressed:false`: `cli/index.ts:862-868`, `cli/commands/exec.ts:403-412`, `cli/commands/daemon.ts:809-814`, `cli/tui.ts:1838-1843`. Juga ada cap biaya/jam (`:176-189`).
- Blocking: `runPromptWithVerify` per epoch (seluruh turn).
- Cancel: `ctl.signal.aborted` di atas loop dan saat sleep retry.
- Verdict: **WEAKLY BOUNDED — KOREKSI 2026-12-09 Round 2.** Klaim lama di artefak ini ("step-limit dikredit sebagai progres", "TUI hardcode `progressed:true`", "breaker tak bisa menembak") **TERBUKTI SALAH** dan sudah tidak berlaku di kode saat ini. Risiko residu: tanpa `maxEpochs` tidak ada batas epoch tetap; breaker hanya berhenti setelah 5 epoch tanpa progres, jadi masih bisa memakan biaya/waktu sebelum berhenti. Tidak ada lagi dasar untuk menyebut loop ini UNBOUNDED.

## 6. Scheduler Cycle / Trigger Drain
- Entry: `src/task/trigger.ts:183` `drain`, `scheduler.cycle()`.
- Kind: cycle + coalesced queue.
- Stop: tidak ada pending, `maxDrain` tercapai, `isRunning` false.
- Hard bound: `maxDrain` default 2 (`trigger.ts:89`); satu pending re-run.
- Blocking: `await cycle`.
- Cancel: `isRunning`/state.
- Verdict: **BOUNDED**, tetapi throughput bisa tertahan saat badai trigger (temuan T3 explore-2).

## 7. Scheduler Lease Renewal
- Entry: `src/task/scheduler.ts:383-400` `setInterval`.
- Kind: interval 5s (`SESSION_RENEW_INTERVAL_MS`).
- Stop: `authorityToken === null`; `disposeSelf`/stop.
- Hard bound: timer period; tak ada batas jumlah renewal (memang heartbeat).
- Blocking: `renewSessionAuthority`.
- Cancel: `stop()` clear interval.
- Verdict: **BOUNDED secara periodik, tetapi rapuh**: `catch { this.loseAuthority() }` (`395-399`) memperlakukan SQLITE_BUSY/IOERR transien sebagai kehilangan otoritas permanen — scheduler mati, bukan retry (explore-2 T2).

## 8. TUI Activity Clock
- Entry: `src/ui/tui/app.ts:2519-2525`.
- Kind: self-rescheduling `setTimeout` 50ms (live animation) / 200ms.
- Stop: `!isBusy() || quitRequested` di awal tick; `stopActivityClock()` di `finally` turn (`1974`) dan `quit()` (`1984`).
- Hard bound: **tidak ada** — tanpa max tick/idle ceiling.
- Blocking: paint sinkron penuh tiap tick.
- Cancel: `stopActivityClock`.
- Verdict: **UNBOUNDED**: jika `host.submit` tak pernah settle, clock terus repaint frame penuh 20×/detik. `releaseTerminal`/`suspend` menahan paint, tetapi rantai timer tetap jalan.

## 9. TUI Event / Paint Loop
- Entry: bus event → repaint (30ms coalesce, `app.ts:783`); activity clock → paint.
- Kind: event + timer.
- Stop: tidak ada loop eksplisit; tiap event/tick.
- Hard bound: coalesce 30ms.
- Blocking: `buildLayout` sinkron.
- Verdict: **BOUNDED per event, tetapi dua sumber paint independen** (bus 30ms + activity 50ms) bisa menghasilkan dua frame penuh per ~50ms saat streaming.

## 10. TUI Turn Queue Drain
- Entry: `cli/tui.ts:2019` drain `queuedPrompts`.
- Kind: queue drain satu turn per iterasi.
- Stop: antrean kosong.
- Hard bound: command per cycle dibatasi 32; **antrean prompt tidak dibatasi**.
- Blocking: satu turn penuh per iterasi.
- Cancel: abort.
- Verdict: **UNBOUNDED queue** — prompt bisa menumpuk selama turn berjalan; loop sendiri berhenti hanya saat antrean kosong.

## 11. Desktop Idle-Reap Chain
- Entry: `desktop/src/bun/daemon-manager.ts:954-970`, rearm `972-1026`.
- Kind: timer 15s/10s self-rearm.
- Stop: intentional disconnect, updating, entry hilang/closed, `daemon.shutdown` sukses.
- Hard bound: tidak ada attempt limit; per key (maks 4) hidup selama entry.
- Blocking: `session.list`/`daemon.shutdown` timeout 1.5s.
- Cancel: `disconnect()` clear semua timer (`1142`).
- Verdict: **UNBOUNDED selama run RUNNING** — polling 15s permanen; RPC gagal → rearm 10s tanpa batas terhadap socket hang.

## 12. Daemon Replay Loop
- Entry: `src/daemon/server.ts:551-577`.
- Kind: replay halaman event.
- Stop: `scanned === 0`, `scanned < 800`, `cursor >= head`, guard `cursor <= prevCursor`.
- Hard bound: 800 event/halaman; **total halaman tidak dibatasi**.
- Blocking: sinkron (sengaja) — memblok event loop.
- Cancel: `#send` false → pause + `pendingReplay`, lanjut dari drain handler (`227-236`).
- Verdict: **WEAKLY BOUNDED** — total replay bisa besar; burst sinkron menahan semua koneksi lain.

## 13. Daemon Live Fan-out / Pump
- Entry: `server.ts:736-757` fan-out; `760-783` pump.
- Kind: event per koneksi, drain semua subscription.
- Stop: `takeFirst()` undefined; conn closed/paused.
- Hard bound: kapasitas queue; overflow → close + `QUEUE_OVERFLOW`.
- Blocking: sinkron.
- Cancellation: `paused` dari backpressure.
- Verdict: **BOUNDED oleh queue**, tetapi amplifikasi 1 event × N conn × M sub; `#pump` per koneksi memindai semua subscription.

## 14. Daemon Lease Heartbeat
- Entry: `src/daemon/host.ts:239` interval 5s.
- Kind: interval.
- Stop: shutdown step 5.
- Hard bound: periodik; tak ada attempt limit.
- Blocking: `writeLease`.
- Verdict: **UNBOUNDED** — gagal tulis hanya warn dan dicoba lagi selamanya tanpa backoff/stop.

## 15. RAG Startup Candidate Loop
- Entry: `src/app/rag-layer.ts:68-90` (fallback `100-113`); inner `vector.ts:530-604/471-524`.
- Kind: sequential fallback across embedding endpoints.
- Stop: `searchHybrid` sukses (`88`) atau kandidat habis → satu keyword-only.
- Hard bound: per kandidat `EMBEDDING_TOTAL_TIMEOUT_MS` 10s; per attempt 3.5s; 4 attempt; ≤3 redirect (1s DNS check). **Tidak ada deadline total.**
- Blocking: ya, sequential sebelum token pertama.
- Cancel: **tidak ada** — `AbortSignal` tidak diteruskan ke `createRagLayer`/`searchHybrid`.
- Verdict: **WEAKLY BOUNDED** — N endpoint stale × 10s = stall startup; breaker baru aktif dari panggilan kedua per endpoint.

## 16. MCP Reconnect Loop
- Entry: `src/mcp/client.ts:458-491`, `ensureConnection` `797-801`.
- Kind: reconnect attempt (single-flight per cycle).
- Stop: connect sukses, error non-recoverable (`119-128`), `attempt >= maxAttempts`.
- Hard bound: 6 attempt; backoff `min(8s, 250·2^(n-1))` + jitter; handshake 15s/attempt; discovery ≤100 halaman.
- Blocking: ya, di jalur tool call.
- Cancel: `signal.throwIfAborted()` + sleep abortable, hanya bila caller memberi signal.
- Verdict: **WEAKLY BOUNDED** — `reconnectInFlight` dibersihkan di `finally`, jadi **tidak ada memori backoff** antar siklus; tiap tool call berikutnya mengulang ~2 menit handshake.

## 17. MCP Request Watchdog / Progress
- Entry: `src/mcp/transport.ts:112-155`, `301-310`.
- Kind: per-request timer + progress reset.
- Stop: response/timeout/close.
- Hard bound: 10× timeout (5 menit untuk 30s).
- Blocking: pending promise.
- Verdict: **WEAKLY BOUNDED** — `notifications/progress` me-reset timer SEMUA pending request tanpa mencocokkan `progressToken`; server noisy = O(pending) per progress + stall panjang.

## 18. SQLite Busy Retry
- Entry: `src/session/persistence.ts:804-816` async 3×; `src/lib/db-path.ts:85-104` sync 8×.
- Kind: retry dengan backoff.
- Stop: sukses / non-contention throw; sync memberi `null` saat menyerah.
- Hard bound: async 3 attempt (25ms,50ms,100ms); sync 8 attempt via `Bun.sleepSync` (~3.8s blok event loop).
- Blocking: sync path memblok event loop.
- Verdict: **BOUNDED**, tetapi sync 3.8s di hot read path (`persistence.ts:2444/2562/4160`, `vector.ts:229`) bisa terasa hang.

## 19. Process Supervisor Restart
- Entry: `src/runtime/process-supervision.ts:166-230`.
- Kind: restart dengan backoff.
- Stop: sukses, non-restartable, `maxAttempts` 3, intensity 5/60s.
- Hard bound: 3 attempt + window 60s.
- Blocking: sleep backoff **tidak bisa dibatalkan**.
- Verdict: **WEAKLY BOUNDED** — budget attempt reset bila exit terakhir >60s, jadi child yang flapping tiap ~61s restart selamanya.

## 20. Rate Limiter Acquire
- Entry: `src/policy/ratelimit.ts:29-41`.
- Kind: `while (true)` tunggu token.
- Stop: token tersedia; signal caller abort.
- Hard bound: tiap sleep ≤ `MAX_TIMER_DELAY_MS`; **total wait tidak dibatasi**.
- Blocking: sleep.
- Cancel: hanya signal caller (`router.ts:245`).
- Verdict: **UNBOUNDED tanpa signal**.

## 21. Update Check
- Entry: `desktop/src/bun/index.ts:432`.
- Kind: interval 6 jam, single-flight.
- Stop: tidak ada; hidup selama app.
- Hard bound: interval; tanpa backoff/retry pada kegagalan berulang.
- Verdict: **BOUNDED periodik**, tetapi handle tidak di-unref dan kegagalan hanya mengulang download.

## 22. Bash Idle Watchdog / Background Jobs
- Entry: `src/tools/bash.ts` idle timer + job polling.
- Kind: idle watchdog + output buffer.
- Stop: proses selesai, idle 120s, timeout 30s default/30 menit unrestricted.
- Hard bound: idle 120s; timeout eksplisit tanpa clamp atas.
- Verdict: **BOUNDED untuk idle**, tetapi perintah yang terus mengeluarkan output boleh 30 menit; job selesai hanya di-reap saat job baru/`bash_output`.

---

## Peta cepat: loop mana yang harus dijaga
1. **Autonomous epoch** — breaker sudah benar (koreksi Round 2); bila ingin hard cap, berikan `maxEpochs` eksplisit atau turunkan `maxConsecutiveNoProgress`. Tidak perlu lagi "jangan kredit progress".
2. **TUI activity clock** — batasi tick atau paint hanya region status; jangan full frame 20fps.
3. **RAG startup** — deadline total + AbortSignal; jangan sequential 10s per endpoint.
4. **MCP reconnect** — simpan backoff/cooldown lintas siklus.
5. **Compaction LLM round** — tambahkan counter round eksplisit selain budget.
6. **Desktop idle-reap / lease heartbeat** — attempt limit + backoff.
7. **SQLite sync retry** — jangan `sleepSync` di hot read path.
8. **Rate limiter** — deadline total, bukan hanya per-sleep.
