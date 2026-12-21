import { useState, useMemo, useEffect, useCallback } from 'react';
import type { PaybillPayment, Student, FeeTier, StudentFeeBalance, MatchMethod, AllocationLine } from '@/types';
import { useAuth, useSchool } from '@/lib/auth';
import { isSupabaseConfigured } from '@/lib/supabase';
import {
  fetchStudents,
  fetchFeeTiers,
  fetchStudentFeeBalances,
  fetchParentPhones,
  fetchPayments,
  confirmMatch,
  fetchAllocationsForPayment,
  fetchOrCreateReceiptNo,
  recordCashPayment,
  addStudent,
  archiveStudent,
  type NewStudentInput,
} from '@/lib/data';
import { LoginPage } from '@/components/LoginPage';
import { LandingPage } from '@/components/LandingPage';
import { OnboardingPage } from '@/components/OnboardingPage';
import { SettingsPage } from '@/components/SettingsPage';
import { TeacherDashboard } from '@/components/TeacherDashboard';
import { DirectorDashboard } from '@/components/DirectorDashboard';
import { Header } from '@/components/Header';
import { StatsBar } from '@/components/StatsBar';
import { ReconciliationFeed } from '@/components/ReconciliationFeed';
import { StudentLedger, WhatsAppModal } from '@/components/StudentLedger';
import { ReceiptModal } from '@/components/ReceiptModal';
import { BroadcastModal } from '@/components/BroadcastModal';
import { CashPaymentModal } from '@/components/CashPaymentModal';
import { AddStudentModal } from '@/components/AddStudentModal';
import { allocatePayment } from '@/lib/paymentAllocation';
import { Smartphone, Banknote } from 'lucide-react';

interface ReceiptState {
  payment: PaybillPayment;
  student: Student;
  allocations: AllocationLine[];
  receiptNo: number;
  outstandingBalance: number;
}

function BursarDashboard() {
  const { user } = useAuth();
  const { currentTerm } = useSchool();
  const [showSettings, setShowSettings] = useState(false);
  const [students, setStudents] = useState<Student[]>([]);
  const [feeTiers, setFeeTiers] = useState<FeeTier[]>([]);
  const [balances, setBalances] = useState<StudentFeeBalance[]>([]);
  const [parentPhoneMap, setParentPhoneMap] = useState<Map<string, string>>(new Map());
  const [payments, setPayments] = useState<PaybillPayment[]>([]);
  const [loading, setLoading] = useState(true);

  const [receiptData, setReceiptData] = useState<ReceiptState | null>(null);
  const [whatsappTarget, setWhatsappTarget] = useState<{ student: Student; paid: number; balance: number } | null>(null);
  const [showBroadcast, setShowBroadcast] = useState(false);
  const [showCashModal, setShowCashModal] = useState(false);
  const [showAddStudent, setShowAddStudent] = useState(false);

  const loadAll = useCallback(async () => {
    const [s, t, b, phones, p] = await Promise.all([
      fetchStudents(),
      fetchFeeTiers(),
      fetchStudentFeeBalances(currentTerm),
      fetchParentPhones(),
      fetchPayments(),
    ]);
    setStudents(s);
    setFeeTiers(t);
    setBalances(b);
    // A phone shared by siblings can't identify a child, so leave it out.
    const shared = new Set(
      phones.filter((a) => phones.some((b) => b.phone === a.phone && b.studentId !== a.studentId)).map((a) => a.phone),
    );
    setParentPhoneMap(new Map(phones.filter((ph) => !shared.has(ph.phone)).map((ph) => [ph.phone, ph.studentId])));
    setPayments(p);
    setLoading(false);
  }, [currentTerm]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const handleMatch = async (paymentId: string, studentId: string, method: MatchMethod, allocations: AllocationLine[]) => {
    const payment = payments.find((p) => p.id === paymentId);
    if (!payment) return;
    await confirmMatch(paymentId, studentId, payment.senderPhone, method, currentTerm, allocations);
    await loadAll();
  };

  const handleCashPayment = async (studentId: string, amount: number) => {
    const student = students.find((s) => s.id === studentId);
    if (!student) return;

    const tierBalances = feeTiers.map((tier) => {
      const b = balances.find((bal) => bal.studentId === studentId && bal.feeTierId === tier.id);
      return {
        feeTierId: tier.id,
        tierName: tier.name,
        priority: tier.priority,
        amountDue: b?.amountDue ?? 0,
        amountPaid: b?.amountPaid ?? 0,
      };
    });
    const { allocations } = allocatePayment(amount, tierBalances);

    const paymentId = await recordCashPayment(studentId, amount, allocations, currentTerm);
    await loadAll();
    setShowCashModal(false);

    const [fetchedAllocations, receiptNo] = await Promise.all([
      fetchAllocationsForPayment(paymentId),
      fetchOrCreateReceiptNo(paymentId, studentId, amount, user?.id ?? ''),
    ]);
    const due = tierBalances.reduce((sum, t) => sum + t.amountDue, 0);
    const paid = tierBalances.reduce((sum, t) => sum + t.amountPaid, 0) + amount;
    setReceiptData({
      payment: {
        id: paymentId,
        mpesaRef: 'CASH',
        senderPhone: 'Cash',
        amount,
        accountRef: 'Cash payment',
        status: 'matched',
        timestamp: new Date().toISOString(),
      },
      student,
      allocations: fetchedAllocations,
      receiptNo,
      outstandingBalance: Math.max(0, due - paid),
    });
  };

  const openReceipt = async (payment: PaybillPayment, student: Student) => {
    const [allocations, receiptNo] = await Promise.all([
      fetchAllocationsForPayment(payment.id),
      fetchOrCreateReceiptNo(payment.id, student.id, payment.amount, user?.id ?? ''),
    ]);
    const studentBalances = balances.filter((b) => b.studentId === student.id);
    const due = studentBalances.reduce((sum, b) => sum + b.amountDue, 0);
    const paid = studentBalances.reduce((sum, b) => sum + b.amountPaid, 0);
    setReceiptData({ payment, student, allocations, receiptNo, outstandingBalance: Math.max(0, due - paid) });
  };

  const handleAddStudent = async (input: NewStudentInput) => {
    await addStudent(input);
    await loadAll();
    setShowAddStudent(false);
  };

  const handleRemoveStudent = async (student: Student) => {
    if (!window.confirm(`Remove ${student.name} from the active roster? Their payment history is kept, but they'll drop off the ledger, cash payment search, and teacher clearance list.`)) {
      return;
    }
    await archiveStudent(student.id);
    await loadAll();
  };

  const stats = useMemo(() => {
    const totalCollections = payments
      .filter((p) => p.status === 'matched')
      .reduce((sum, p) => sum + p.amount, 0);
    const unmatchedCount = payments.filter((p) => p.status === 'unmatched').length;
    const pendingCount = payments.filter((p) => p.status === 'pending').length;
    const totalArrears = balances.reduce((sum, b) => sum + Math.max(0, b.amountDue - b.amountPaid), 0);
    return { totalCollections, unmatchedCount, pendingCount, totalArrears };
  }, [payments, balances]);

  if (loading) {
    return (
      <div className="min-h-screen bg-slate-50">
        <Header onOpenSettings={() => setShowSettings(true)} />
        <div className="max-w-[1400px] mx-auto px-8 py-16 text-center text-sm text-slate-500">Loading dashboard...</div>
      </div>
    );
  }

  if (showSettings) {
    return (
      <div className="min-h-screen bg-slate-50">
        <Header onOpenSettings={() => setShowSettings(false)} />
        <SettingsPage onBack={() => setShowSettings(false)} />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-50">
      <Header onOpenSettings={() => setShowSettings(true)} />

      <main className="max-w-[1400px] mx-auto px-8 py-8 space-y-6">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-2xl font-bold text-slate-900">Fees Reconciliation Dashboard</h2>
            <p className="text-sm text-slate-500 mt-1">
              {new Date().toLocaleDateString('en-KE', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}
            </p>
          </div>
          <div className="flex items-center gap-3">
            <button
              onClick={() => setShowCashModal(true)}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-emerald-500 text-white text-sm font-semibold hover:bg-emerald-600 transition-colors shadow-sm"
            >
              <Banknote className="w-4 h-4" />
              Record Cash Payment
            </button>
            <button
              onClick={() => setShowBroadcast(true)}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-amber-500 text-white text-sm font-semibold hover:bg-amber-600 transition-colors shadow-sm"
            >
              <Smartphone className="w-4 h-4" />
              Broadcast Overdue SMS Reminders
            </button>
          </div>
        </div>

        <StatsBar {...stats} />

        <ReconciliationFeed
          payments={payments}
          students={students}
          feeTiers={feeTiers}
          balances={balances}
          parentPhoneMap={parentPhoneMap}
          onMatch={handleMatch}
          onViewReceipt={openReceipt}
        />

        <StudentLedger
          students={students}
          balances={balances}
          onWhatsAppAlert={(student, _due, paid, balance) => setWhatsappTarget({ student, paid, balance })}
          onAddStudent={() => setShowAddStudent(true)}
          onRemoveStudent={handleRemoveStudent}
        />
      </main>

      {receiptData && (
        <ReceiptModal
          payment={receiptData.payment}
          student={receiptData.student}
          allocations={receiptData.allocations}
          receiptNo={receiptData.receiptNo}
          outstandingBalance={receiptData.outstandingBalance}
          onClose={() => setReceiptData(null)}
        />
      )}

      {whatsappTarget && (
        <WhatsAppModal
          student={whatsappTarget.student}
          paid={whatsappTarget.paid}
          balance={whatsappTarget.balance}
          onClose={() => setWhatsappTarget(null)}
        />
      )}

      {showAddStudent && (
        <AddStudentModal
          feeTiers={feeTiers}
          onClose={() => setShowAddStudent(false)}
          onSubmit={handleAddStudent}
        />
      )}

      {showCashModal && (
        <CashPaymentModal
          students={students}
          feeTiers={feeTiers}
          balances={balances}
          onClose={() => setShowCashModal(false)}
          onSubmit={handleCashPayment}
        />
      )}

      {showBroadcast && (
        <BroadcastModal students={students} balances={balances} onClose={() => setShowBroadcast(false)} />
      )}
    </div>
  );
}

function App() {
  const { user, profile, school, loading, refresh, signOut } = useAuth();
  const [screen, setScreen] = useState<'landing' | 'signin' | 'signup'>('landing');

  if (!isSupabaseConfigured) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center px-4">
        <div className="max-w-md text-center">
          <h1 className="text-lg font-bold text-slate-900">Supabase not configured</h1>
          <p className="text-sm text-slate-500 mt-2">
            Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in your environment, then run the
            migrations in supabase/migrations (see SETUP.md).
          </p>
        </div>
      </div>
    );
  }

  if (loading) {
    return <div className="min-h-screen bg-slate-50 flex items-center justify-center text-sm text-slate-500">Loading...</div>;
  }

  if (!user) {
    if (screen === 'signin' || screen === 'signup') {
      return <LoginPage initialMode={screen} onBack={() => setScreen('landing')} />;
    }
    return (
      <LandingPage onSignIn={() => setScreen('signin')} onSignUp={() => setScreen('signup')} />
    );
  }

  // Signed in, but not part of a school yet: create one or join one.
  if (!profile || !profile.schoolId) {
    return <OnboardingPage />;
  }

  // Belongs to a school, but it couldn't be loaded (network error, or removed mid-session).
  if (!school) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center px-4">
        <div className="max-w-md text-center">
          <h1 className="text-lg font-bold text-slate-900">Couldn&apos;t load your school</h1>
          <p className="text-sm text-slate-500 mt-2">Check your connection and try again.</p>
          <div className="mt-5 flex items-center justify-center gap-3">
            <button
              onClick={() => void refresh()}
              className="px-4 py-2 rounded-lg bg-emerald-600 text-white text-sm font-semibold hover:bg-emerald-700"
            >
              Retry
            </button>
            <button
              onClick={() => void signOut()}
              className="px-4 py-2 rounded-lg border border-slate-300 text-slate-700 text-sm font-semibold hover:bg-white"
            >
              Sign out
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (profile.role === 'teacher') {
    return <TeacherDashboard />;
  }

  if (profile.role === 'director') {
    return (
      <div className="min-h-screen bg-slate-50">
        <Header />
        <DirectorDashboard />
      </div>
    );
  }

  return <BursarDashboard />;
}

export default App;
