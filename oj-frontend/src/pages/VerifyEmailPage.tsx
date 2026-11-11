import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { ApiError } from '../api/client';

/**
 * 인증 링크만으로는 인증하지 않고, 가입 때 정한 비밀번호를 다시 받는다.
 * 남이 내 이메일로 먼저 가입해 둔 계정(비밀번호를 그 사람이 앎)을 링크 클릭 한 번으로
 * 내 계정처럼 인증해 주는 일을 막기 위해서다.
 */
export function VerifyEmailPage() {
  const [searchParams] = useSearchParams();
  const token = searchParams.get('token');
  const { verifyEmail } = useAuth();
  const navigate = useNavigate();
  const [password, setPassword] = useState('');
  const [status, setStatus] = useState<'idle' | 'verifying' | 'done'>('idle');
  const [error, setError] = useState<string | null>(token ? null : '인증 토큰이 없습니다.');

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!token) return;
    setError(null);
    setStatus('verifying');
    try {
      await verifyEmail(token, password);
      setStatus('done');
      setTimeout(() => navigate('/problems'), 1500);
    } catch (err) {
      setStatus('idle');
      setError(err instanceof ApiError ? err.message : '인증에 실패했습니다.');
    }
  }

  if (status === 'done') {
    return (
      <div className="mx-auto max-w-sm rounded border border-ink-500 bg-white p-6 text-center text-sm">
        <p className="font-bold text-[var(--color-ac)]">인증 완료! 잠시 후 이동합니다.</p>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-sm rounded border border-ink-500 bg-white p-6 text-sm">
      <h1 className="text-2xl font-bold">이메일 인증</h1>
      {token && (
        <form onSubmit={onSubmit} className="mt-6 flex flex-col gap-4">
          <p className="text-xs text-fg-muted">
            가입할 때 정한 비밀번호를 입력하면 인증이 완료됩니다. 본인이 가입하지 않았다면 이 페이지를 닫으세요.
          </p>
          <label className="flex flex-col gap-1">
            비밀번호
            <input
              type="password"
              required
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="rounded border border-ink-500 bg-white px-3 py-2 text-sm outline-none focus:border-[var(--color-brand)]"
            />
          </label>
          <button
            type="submit"
            disabled={status === 'verifying'}
            className="mt-2 rounded bg-[var(--color-brand)] py-2 font-bold text-white hover:bg-[var(--color-brand-dim)] disabled:opacity-60"
          >
            {status === 'verifying' ? '인증 중...' : '인증하기'}
          </button>
        </form>
      )}
      {error && (
        <>
          <p className="mt-4 font-bold text-[var(--color-wa)]">{error}</p>
          <p className="mt-2 text-xs text-fg-muted">
            비밀번호가 기억나지 않으면 같은 이메일로 다시 가입하면 됩니다(인증 전 계정은 새 정보로 바뀝니다).{' '}
            <Link to="/resend-verification" className="text-[var(--color-brand)] hover:underline">
              인증 메일 다시 받기
            </Link>
          </p>
        </>
      )}
    </div>
  );
}
