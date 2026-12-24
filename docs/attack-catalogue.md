# Attack Catalogue (Frozen Before Implementation)

This catalogue is frozen before the prototype is built, per the Design Science
Research Methodology used in this project. Each attack maps to a fraud class,
the detecting mechanism and an expected outcome. After implementation, the
red team will execute each attack and record: Detected, Detected Late, Missed,
or Blocked. Missed attacks are findings, not failures — they define residual risk.

**Attacker capability assumed (unless stated otherwise):**
- Database administrator access to the SACCO database and application logs
- The plug-in's source code
- No validator keys, no access to the off-chain PostgreSQL store

---

## Attack Table

| ID | Attack | Fraud Class | Expected Detection | Mechanism |
|----|--------|-------------|-------------------|-----------|
| A1 | Edit the amount of a committed row | F1 | MODIFIED at reconciliation | Recomputed leaf ≠ anchored root |
| A2 | Delete a committed row | F1 | DELETED; hash chain gap | Missing leaf; chain breaks |
| A3 | Edit a row AND its application audit log together | F1 | MODIFIED | Log is irrelevant — leaf recomputed from DB row |
| A4 | Insert a row by direct SQL (bypass plug-in) | F2 | UNANCHORED | Row has no commitment (requires CDC mode) |
| A5 | Disable the adapter or CDC for a period | F3 | SILENT alert | High-water-mark stalls; heartbeat gap |
| A6 | Withhold a subset of transactions from the plug-in | F3 | UNANCHORED rows | Replica rows without commitments |
| A7 | Alter the plug-in's stored leaf, chain value or proof | F1 | Proof fails against anchored root | Merkle proof check |
| A8 | Replay an old commit request | Integrity | Rejected | Idempotency key |
| A9 | Forge or alter a receipt QR payload | F5 | Signature or proof check fails | Ed25519 signature + Merkle proof |
| A10 | Guess SMS codes from one number | F5 | Throttled + locked out | 3-attempt lockout per receipt per phone |
| A10b | Guess SMS codes from many numbers | F5 | Throttled globally | Global rate limiter |
| A11 | Rewrite anchored history in B0 (operator malicious) | F1 | **B0 fails** / B1,B2 survive | B0 baseline; B1 witnesses; B2 QBFT |
| A12 | Enter a fabricated transaction through the legitimate path | F4 | Anomaly score raised | Isolation Forest + threshold rules |
| A13 | Back-date an entry by editing its business timestamp | F1/F4 | MODIFIED leaf; timestamp-gap feature | Leaf recompute + anomaly feature |
| A14 | Stealth variants of A12 (amounts and timing below thresholds) | F4 | Stealth curve (expected to degrade) | Anomaly detector stealth analysis |

---

## Fraud Classes

| Class | Description |
|-------|-------------|
| F1 | A committed record is later modified or deleted |
| F2 | A row is inserted without passing through the plug-in |
| F3 | Transactions are withheld from the plug-in, or capture is disabled |
| F4 | A false record is created at the source (fictitious loan, ghost member) |
| F5 | A receipt is forged or altered |

---

## Residual Risks (Stated Honestly)

| Risk | Condition |
|------|-----------|
| A4 (bypass) is invisible | Only if database-mode CDC is NOT deployed |
| A5 (one record withheld) | If BOTH the plug-in and the database are bypassed simultaneously |
| A11 against B0 | If the operator is malicious — B1 or B2 must be used |
| A12/A14 (fabrication) | A careful insider can stay below anomaly thresholds — probabilistic only |
| Two validators compromised | Defeats B2 history — out of scope |

---

## Red Team Protocol

**Who:** At least 3 classmates outside the group, given the catalogue and
capability list 48 hours before the session.

**What they receive:**
- This attack catalogue
- The capability list above
- Access to the running prototype (no validator keys)
- 3 hours to attempt each attack plus any new attacks they discover

**Recording format per attack:**
```
Attack ID: A_
Attempted: yes/no
Result: Detected / Detected Late / Missed / Blocked
Time to detection: N minutes / N seconds
Notes:
```

New attacks discovered by the red team are added as A15, A16, etc.
