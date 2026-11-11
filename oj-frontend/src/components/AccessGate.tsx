import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { isClubMember } from '../lib/clubMember';
import { GATE_TEXT } from '../lib/accessGate';

/**
 * 페이지 접근 등급. 홈페이지(gate.js)와 같은 기준을 쓴다.
 *   'login'  - 로그인만 하면 됨(일반 회원도 가능)
 *   'member' - 동아리 부원(MEMBER) 또는 관리자만
 */
export type AccessLevel = 'login' | 'member';

/**
 * 페이지 전체를 막는 안내 화면. 리다이렉트 대신 이 화면을 보여줘서
 * 왜 못 보는지 알 수 있게 한다(홈페이지 게이트와 같은 방식).
 */
export function AccessGateScreen({ level }: { level: AccessLevel }) {
  const location = useLocation();
  const { user } = useAuth();
  // 로그인조차 안 한 사람에게 "관리자에게 부원 등록을 요청"이라고 하면 안 되므로
  // 부원 전용 페이지도 로그인 여부에 따라 설명을 나눈다.
  const text = level === 'member' && !user ? GATE_TEXT.memberAnon : GATE_TEXT[level];
  const redirect = encodeURIComponent(location.pathname + location.search);

  return (
    <section className="mx-auto max-w-2xl py-10">
      <h2 className="text-lg font-bold">{text.title}</h2>
      <p className="mt-2 text-sm text-fg-muted">{text.message}</p>
      <div className="mt-5 flex gap-2">
        {user ? (
          <Link
            to="/"
            className="rounded bg-[var(--color-brand)] px-4 py-2 text-sm font-bold text-white hover:bg-[var(--color-brand-dim)]"
          >
            홈으로
          </Link>
        ) : (
          <>
            <Link
              to={`/login?redirect=${redirect}`}
              className="rounded bg-[var(--color-brand)] px-4 py-2 text-sm font-bold text-white hover:bg-[var(--color-brand-dim)]"
            >
              로그인
            </Link>
            <Link
              to="/signup"
              className="rounded border border-ink-500 px-4 py-2 text-sm font-bold hover:border-[var(--color-brand)] hover:text-[var(--color-brand)]"
            >
              회원가입
            </Link>
          </>
        )}
      </div>
    </section>
  );
}

/**
 * 등급을 만족하지 못하면 안내 화면을, 만족하면 children을 보여준다.
 * 라우트 자체는 열어두고 내용만 가리므로 헤더의 탭은 그대로 남는다.
 */
export function AccessGate({
  level,
  children,
}: {
  level: AccessLevel;
  children: React.ReactNode;
}) {
  const { user, loading } = useAuth();
  if (loading) return <p className="text-sm text-fg-muted">불러오는 중...</p>;

  if (!user) return <AccessGateScreen level={level} />;
  if (level === 'member' && !isClubMember(user.role)) {
    return <AccessGateScreen level="member" />;
  }
  return <>{children}</>;
}
