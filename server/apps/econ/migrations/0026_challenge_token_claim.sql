-- Once-only token payout per completed weekly challenge (150 tokens each,
-- claimed from POST /api/challenge/v2/updateProgress). Progress reports repeat
-- after completion, so this row is the gate that stops double payment.
CREATE TABLE IF NOT EXISTS challenge_token_claim (
	account_id INTEGER NOT NULL,
	challenge_map_id INTEGER NOT NULL,
	challenge_id INTEGER NOT NULL,
	tokens INTEGER NOT NULL,
	granted_at TEXT NOT NULL,
	PRIMARY KEY (account_id, challenge_map_id, challenge_id)
);
