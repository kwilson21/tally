-- Recreate bill_payment_category triggers to also clear jev_mixed and jev_also_category_id when setting bill category,
-- and add missing foreign-key indexes for transactions.account_id, accounts.plaid_item_id (partial),
-- bill_payments.bill_id, and bill_payments.transaction_id.

DROP TRIGGER IF EXISTS bill_payment_category;
DROP TRIGGER IF EXISTS bill_payment_category_on_repoint;

CREATE TRIGGER bill_payment_category
AFTER INSERT ON bill_payments
WHEN NEW.status = 'linked'
BEGIN
	UPDATE transactions
	SET category_id = (SELECT category_id FROM bills WHERE id = NEW.bill_id),
		category_source = 'bill',
		category_confidence = NULL,
		jev_category_id = NULL,
		jev_mixed = NULL,
		jev_also_category_id = NULL,
		jev_none_fit = 0,
		category_suggestion_id = NULL
	WHERE id = NEW.transaction_id
		AND ((category_id IS NULL AND category_source IS NULL) OR category_source IN ('jev', 'bill'))
		AND (SELECT category_id FROM bills WHERE id = NEW.bill_id) IS NOT NULL;
END;

CREATE TRIGGER bill_payment_category_on_repoint
AFTER UPDATE OF transaction_id ON bill_payments
WHEN NEW.status = 'linked'
BEGIN
	UPDATE transactions
	SET category_id = (SELECT category_id FROM bills WHERE id = NEW.bill_id),
		category_source = 'bill',
		category_confidence = NULL,
		jev_category_id = NULL,
		jev_mixed = NULL,
		jev_also_category_id = NULL,
		jev_none_fit = 0,
		category_suggestion_id = NULL
	WHERE id = NEW.transaction_id
		AND ((category_id IS NULL AND category_source IS NULL) OR category_source IN ('jev', 'bill'))
		AND (SELECT category_id FROM bills WHERE id = NEW.bill_id) IS NOT NULL;
END;

CREATE INDEX IF NOT EXISTS transactions_account_id ON transactions(account_id);
CREATE INDEX IF NOT EXISTS accounts_plaid_item_id ON accounts(plaid_item_id) WHERE plaid_item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS bill_payments_bill_id ON bill_payments(bill_id);
CREATE INDEX IF NOT EXISTS bill_payments_transaction_id ON bill_payments(transaction_id);
