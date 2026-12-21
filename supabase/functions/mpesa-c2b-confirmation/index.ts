// Supabase Edge Function: receives Safaricom Daraja's C2B "Confirmation" callback for
// EVERY school on the platform, works out which school the payment belongs to, records
// it, and auto-reconciles it using the same priority order as the app:
// known parent phone first, then fuzzy admission-number extraction. Ambiguous or
// unmatched payments are left for that school's bursar to resolve in the app.
//
// Routing: Daraja reports the paybill the money was paid to (BusinessShortCode). The
// payment goes to the school that has that paybill AND has been verified by the
// platform operator (schools.paybill_verified). Unverified claims are ignored, so a
// school can't register someone else's paybill and receive their payments.
//
// Every query below is scoped to the resolved school_id. This function uses the service
// role (which bypasses row-level security), so that scoping is the only isolation here.
//
// Deploy:  supabase functions deploy mpesa-c2b-confirmation --no-verify-jwt
// Secret:  supabase secrets set WEBHOOK_SECRET="a-long-random-string"
// Register the callback URL with Safaricom as:
//   https://<project-ref>.supabase.co/functions/v1/mpesa-c2b-confirmation?secret=<WEBHOOK_SECRET>

import { createClient } from 'npm:@supabase/supabase-js@2';

const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const WEBHOOK_SECRET = Deno.env.get('WEBHOOK_SECRET');

const accepted = () => new Response(JSON.stringify({ ResultCode: 0, ResultDesc: 'Accepted' }), { status: 200 });
const rejected = (status: number, desc: string) =>
  new Response(JSON.stringify({ ResultCode: 1, ResultDesc: desc }), { status });

interface AdmissionCandidate {
  admissionNo: string;
  confidence: 'high' | 'medium';
}

function extractAdmissionCandidates(rawText: string): AdmissionCandidate[] {
  if (!rawText) return [];
  const text = rawText.trim();
  const candidates = new Map<string, AdmissionCandidate>();

  const prefixedPattern = /adm(?:ission)?\.?\s*(?:no\.?|number|#)?\s*[\s.\-:#]*?(\d{3,6})/gi;
  let match: RegExpExecArray | null;
  while ((match = prefixedPattern.exec(text)) !== null) {
    candidates.set(match[1], { admissionNo: match[1], confidence: 'high' });
  }

  const barePattern = /\d{3,6}/g;
  while ((match = barePattern.exec(text)) !== null) {
    if (!candidates.has(match[0])) {
      candidates.set(match[0], { admissionNo: match[0], confidence: 'medium' });
    }
  }

  return Array.from(candidates.values());
}

function normalizePhone(phone: string): string {
  return phone.replace(/\D/g, '').slice(-9);
}

interface DarajaC2BPayload {
  TransID: string;
  TransAmount: string;
  MSISDN: string;
  BillRefNumber: string;
  BusinessShortCode: string | number;
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return rejected(405, 'Method not allowed');

  // Safaricom can't send a Supabase token, so a shared secret in the URL is the gate.
  if (!WEBHOOK_SECRET || new URL(req.url).searchParams.get('secret') !== WEBHOOK_SECRET) {
    return rejected(401, 'Unauthorized');
  }

  let body: DarajaC2BPayload;
  try {
    body = await req.json();
  } catch {
    return rejected(400, 'Invalid payload');
  }

  const amount = Number(body.TransAmount);
  const senderPhone = body.MSISDN ?? '';
  const accountRef = body.BillRefNumber ?? '';
  const mpesaRef = body.TransID;
  const shortCode = String(body.BusinessShortCode ?? '').trim();

  if (!mpesaRef || !amount || !senderPhone || !shortCode) {
    return rejected(400, 'Missing required fields');
  }

  // Which school owns this paybill?
  const { data: school } = await supabase
    .from('schools')
    .select('id, current_term')
    .eq('paybill_number', shortCode)
    .eq('paybill_verified', true)
    .maybeSingle();

  if (!school) {
    // Acknowledge so Safaricom doesn't keep retrying, but there's nowhere to file this.
    // Logged so the platform operator can see it (and verify the school's paybill).
    console.warn(`No verified school for paybill ${shortCode}; payment ${mpesaRef} for KSh ${amount} not recorded.`);
    return accepted();
  }

  const schoolId: string = school.id;
  const term: string = school.current_term;

  // Record the raw payment first — it must succeed even if auto-matching fails,
  // so nothing is lost and the bursar can always reconcile by hand.
  const { data: payment, error: insertError } = await supabase
    .from('payments')
    .insert({
      school_id: schoolId,
      mpesa_ref: mpesaRef,
      sender_phone: senderPhone,
      amount,
      account_ref: accountRef,
      status: 'pending',
    })
    .select('id')
    .single();

  let paymentId: string | undefined = payment?.id;
  if (insertError?.code === '23505') {
    // Safaricom retry: finish the job if the first attempt stopped partway.
    const { data: existing, error } = await supabase
      .from('payments')
      .select('id, status')
      .eq('school_id', schoolId)
      .eq('mpesa_ref', mpesaRef)
      .maybeSingle();
    if (error) return rejected(500, 'Could not check payment');
    if (!existing || existing.status !== 'pending') return accepted();
    paymentId = existing.id;
  }
  if (!paymentId) {
    console.error(`Failed to record payment ${mpesaRef}:`, insertError?.message);
    return rejected(500, 'Could not record payment');
  }

  // Phone numbers: all of this school's active children linked to the sender.
  const normalizedSender = normalizePhone(senderPhone);
  let phoneStudentIds: string[] = [];
  if (normalizedSender.length >= 9) {
    const { data, error } = await supabase
      .from('parent_phones')
      .select('student_id, students!inner(is_active)')
      .eq('school_id', schoolId)
      .eq('phone', normalizedSender)
      .eq('students.is_active', true);
    if (error) return rejected(500, 'Could not match payment');
    phoneStudentIds = (data ?? []).map((p) => p.student_id);
  }

  // 1. The admission number typed by the parent comes first.
  const candidates = extractAdmissionCandidates(accountRef);
  let admissionIds: string[] = [];
  if (candidates.length > 0) {
    const { data, error } = await supabase
      .from('students')
      .select('id, admission_no')
      .eq('school_id', schoolId)
      .eq('is_active', true)
      .in('admission_no', candidates.map((c) => c.admissionNo));
    if (error) return rejected(500, 'Could not match payment');
    const high = (data ?? []).filter((s) =>
      candidates.some((c) => c.admissionNo === s.admission_no && c.confidence === 'high'),
    );
    admissionIds = (high.length > 0 ? high : data ?? []).map((s) => s.id);
  }

  let matchedStudentId: string | null = null;
  let matchMethod: 'phone' | 'fuzzy' | null = null;
  if (admissionIds.length === 1) {
    matchedStudentId = admissionIds[0];
    matchMethod = 'fuzzy';
  } else {
    // 2. Phone, only when it points to exactly one child.
    const pool = admissionIds.length > 0 ? phoneStudentIds.filter((id) => admissionIds.includes(id)) : phoneStudentIds;
    if (pool.length === 1) {
      matchedStudentId = pool[0];
      matchMethod = 'phone';
    }
  }

  const { error: applyError } =
    matchedStudentId && matchMethod
      ? await supabase.rpc('allocate_payment', {
          p_payment: paymentId,
          p_student: matchedStudentId,
          p_method: matchMethod,
          p_term: term,
        })
      : await supabase.from('payments').update({ status: 'unmatched' }).eq('id', paymentId);

  if (applyError) {
    console.error(`Failed to apply payment ${mpesaRef}:`, applyError.message);
    return rejected(500, 'Could not apply payment');
  }
  return accepted();
});
