-- Applies a payment to a student's balances in one transaction.
-- security invoker: RLS still applies to signed-in users.
create or replace function allocate_payment(p_payment uuid, p_student uuid, p_method text, p_term text)
returns void language plpgsql security invoker set search_path = public as $$
declare
  v_pay payments%rowtype;
  v_bal record;
  v_left numeric;
  v_take numeric;
  v_phone text;
begin
  -- Lock the payment so it can only be applied once.
  select * into v_pay from payments where id = p_payment for update;
  if not found then raise exception 'Payment not found'; end if;
  if v_pay.status = 'matched' then
    if v_pay.matched_student_id = p_student then return; end if;
    raise exception 'Payment is already matched to another student';
  end if;
  if not exists (select 1 from students where id = p_student and school_id = v_pay.school_id and is_active) then
    raise exception 'Student not found';
  end if;

  v_left := v_pay.amount;
  for v_bal in
    select b.id, b.fee_tier_id, b.amount_due - b.amount_paid as owed
    from student_fee_balances b join fee_tiers t on t.id = b.fee_tier_id
    where b.student_id = p_student and b.term = p_term and b.school_id = v_pay.school_id
    order by t.priority, b.id
    for update of b
  loop
    exit when v_left <= 0;
    continue when v_bal.owed <= 0;
    v_take := least(v_left, v_bal.owed);
    update student_fee_balances set amount_paid = amount_paid + v_take where id = v_bal.id;
    insert into payment_allocations (school_id, payment_id, student_id, fee_tier_id, term, amount)
    values (v_pay.school_id, p_payment, p_student, v_bal.fee_tier_id, p_term, v_take);
    v_left := v_left - v_take;
  end loop;

  update payments set status = 'matched', matched_student_id = p_student, match_method = p_method
  where id = p_payment;

  v_phone := right(regexp_replace(v_pay.sender_phone, '\D', '', 'g'), 9);
  if length(v_phone) = 9 then
    insert into parent_phones (school_id, phone, student_id)
    values (v_pay.school_id, v_phone, p_student)
    on conflict (phone, student_id) do nothing;
  end if;
end $$;

create or replace function record_cash_payment(p_student uuid, p_amount numeric, p_term text)
returns uuid language plpgsql security invoker set search_path = public as $$
declare v_id uuid;
begin
  if p_amount is null or p_amount <= 0 then raise exception 'Amount must be above zero'; end if;
  insert into payments (sender_phone, amount, account_ref, status)
  values ('Cash', p_amount, 'Cash payment at bursar office', 'pending')
  returning id into v_id;
  perform allocate_payment(v_id, p_student, 'manual', p_term);
  return v_id;
end $$;

revoke execute on function allocate_payment(uuid, uuid, text, text) from public, anon;
revoke execute on function record_cash_payment(uuid, numeric, text) from public, anon;
grant execute on function allocate_payment(uuid, uuid, text, text) to authenticated, service_role;
grant execute on function record_cash_payment(uuid, numeric, text) to authenticated, service_role;
