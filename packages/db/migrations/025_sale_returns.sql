-- Returns from customers, and wrong billing corrected: the credit note.
--
-- A return always starts from a receipt. It says which lines of that receipt
-- came back and how many, gives the money back, and puts the stock back - one
-- numbered document, posted whole or not at all. The receipt itself is never
-- touched: what was sold stays sold, and the credit note stands beside it.
--
-- Two kinds. 'customer_return': the customer brought goods back. Goods fit to
-- sell go back on the shelf; damaged goods come back onto the books and are
-- written off in the same breath, so the loss is visible. 'billing_error': the
-- wrong thing was rung up and the goods never left, so the stock goes back.

-- Added only; nothing in this migration uses them.
ALTER TYPE cash_reason ADD VALUE 'customer_refund';
ALTER TYPE exception_kind ADD VALUE 'sale_return';

CREATE TABLE sale_return (
    id              uuid PRIMARY KEY,                    -- made by the client: a retry is the same return
    credit_note_no  text NOT NULL UNIQUE,                -- 'KANA-CN-000001', per branch, gapless
    sale_id         uuid NOT NULL REFERENCES sale(id),
    branch_id       uuid NOT NULL REFERENCES branch(id),
    customer_id     uuid REFERENCES customer(id),
    kind            text NOT NULL CHECK (kind IN ('customer_return', 'billing_error')),
    reason          text NOT NULL CHECK (length(trim(reason)) >= 3),
    returned_by     uuid NOT NULL REFERENCES person(id), -- who gave the refund, not who made the sale
    cash_point_id   uuid REFERENCES cash_point(id),      -- the till the cash came out of, if any did
    shift_id        uuid REFERENCES shift(id),
    total           numeric(14,2) NOT NULL CHECK (total >= 0),
    currency        char(3) NOT NULL DEFAULT 'USD',
    occurred_at     timestamptz NOT NULL,
    recorded_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON sale_return (sale_id);
CREATE INDEX ON sale_return (branch_id, occurred_at);
CREATE INDEX ON sale_return (occurred_at);
CREATE INDEX ON sale_return (customer_id) WHERE customer_id IS NOT NULL;
CREATE INDEX ON sale_return (shift_id) WHERE shift_id IS NOT NULL;
-- A credit note's number, for finding a day close's credit notes by range.
CREATE INDEX sale_return_branch_number ON sale_return (branch_id, (substring(credit_note_no from '(\d+)$')::bigint));

CREATE TABLE sale_return_line (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    return_id     uuid NOT NULL REFERENCES sale_return(id),
    line_no       integer NOT NULL,
    sale_line_id  uuid NOT NULL REFERENCES sale_line(id),
    product_id    uuid NOT NULL REFERENCES product(id),
    pack_id       uuid NOT NULL REFERENCES product_pack(id),
    -- In base units, so one tin out of a case of 24 can come back exactly.
    qty_base      numeric(14,4) NOT NULL CHECK (qty_base > 0),
    refund_total  numeric(14,2) NOT NULL CHECK (refund_total >= 0),
    -- What the goods cost when they were sold: cost of sales is reversed at the same figure.
    unit_cost     numeric(14,4),
    condition     text NOT NULL CHECK (condition IN ('resaleable', 'damaged')),
    movement_seq  bigint NOT NULL UNIQUE REFERENCES stock_movement(seq),
    write_off_seq bigint UNIQUE REFERENCES stock_movement(seq),
    UNIQUE (return_id, line_no),
    UNIQUE (return_id, sale_line_id),
    CONSTRAINT damaged_is_written_off CHECK ((condition = 'damaged') = (write_off_seq IS NOT NULL))
);
CREATE INDEX ON sale_return_line (sale_line_id);
CREATE INDEX ON sale_return_line (product_id);

CREATE TABLE sale_return_payment (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    return_id       uuid NOT NULL REFERENCES sale_return(id),
    payment_type_id text NOT NULL REFERENCES payment_type(id),
    amount          numeric(14,2) NOT NULL CHECK (amount > 0),
    reference       text,
    UNIQUE (return_id, payment_type_id)
);

CREATE TRIGGER sale_return_immutable BEFORE UPDATE OR DELETE ON sale_return
    FOR EACH ROW EXECUTE FUNCTION document_is_immutable();
CREATE TRIGGER sale_return_line_immutable BEFORE UPDATE OR DELETE ON sale_return_line
    FOR EACH ROW EXECUTE FUNCTION document_is_immutable();
CREATE TRIGGER sale_return_payment_immutable BEFORE UPDATE OR DELETE ON sale_return_payment
    FOR EACH ROW EXECUTE FUNCTION document_is_immutable();

-- Every sales figure in the system reads this one view, so no report can
-- forget that goods came back. A return is a negative line on the day it was
-- GIVEN (never the day of the sale: a closed day does not change), against the
-- cashier who made the sale.
CREATE VIEW trading_line AS
SELECT s.id AS sale_id, NULL::uuid AS return_id, false AS is_return,
       s.branch_id, s.cashier_id, s.occurred_at,
       l.product_id, l.qty_base, l.line_total, l.discount, l.line_total + l.discount AS gross, l.unit_cost
FROM sale s JOIN sale_line l ON l.sale_id = s.id
UNION ALL
SELECT r.sale_id, r.id, true,
       r.branch_id, s.cashier_id, r.occurred_at,
       l.product_id, -l.qty_base, -l.refund_total, 0::numeric(14,2), 0::numeric(14,2), l.unit_cost
FROM sale_return r JOIN sale s ON s.id = r.sale_id JOIN sale_return_line l ON l.return_id = r.id;

-- What each customer owes: charged to account, less credited back, less payments not voided.
CREATE OR REPLACE VIEW customer_balance AS
SELECT c.id AS customer_id,
       coalesce(s.charged, 0)                                                 AS charged,
       coalesce(p.paid, 0)                                                    AS paid,
       coalesce(s.charged, 0) - coalesce(r.returned, 0) - coalesce(p.paid, 0) AS balance,
       coalesce(r.returned, 0)                                                AS returned
FROM customer c
LEFT JOIN (SELECT sa.customer_id, sum(sp.amount) AS charged
           FROM sale sa JOIN sale_payment sp ON sp.sale_id = sa.id AND sp.payment_type_id = 'account'
           GROUP BY sa.customer_id) s ON s.customer_id = c.id
LEFT JOIN (SELECT sr.customer_id, sum(rp.amount) AS returned
           FROM sale_return sr JOIN sale_return_payment rp ON rp.return_id = sr.id AND rp.payment_type_id = 'account'
           GROUP BY sr.customer_id) r ON r.customer_id = c.id
LEFT JOIN (SELECT customer_id, sum(amount) AS paid FROM customer_payment WHERE voided_at IS NULL GROUP BY customer_id) p ON p.customer_id = c.id;

-- A day close covers a range of credit notes the way it covers a range of receipts.
ALTER TABLE day_close
    ADD COLUMN from_credit_no bigint NOT NULL DEFAULT 0,
    ADD COLUMN to_credit_no   bigint NOT NULL DEFAULT 0,
    ADD COLUMN returns_total  numeric(14,2) NOT NULL DEFAULT 0,
    ADD CONSTRAINT day_close_credits_forward CHECK (to_credit_no >= from_credit_no);

-- Giving money back is where a till is robbed politely, so a cashier cannot do
-- it alone. It can be granted to one person in Staff > Access.
INSERT INTO permission (id, description) VALUES
    ('sale.return', 'Take goods back or correct wrong billing: refund a receipt and issue a credit note');
INSERT INTO role_permission (role_id, permission_id) VALUES
    ('supervisor',     'sale.return'),
    ('branch_manager', 'sale.return'),
    ('administrator',  'sale.return');
