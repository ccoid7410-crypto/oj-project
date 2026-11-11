import { useEffect, useState } from 'react';
import { api, ApiError } from '../../api/client';
import type { AdminUser, Role } from '../../api/types';
import { useAuth } from '../../context/AuthContext';

const ROLE_LABEL: Record<Role, string> = {
  USER: '일반',
  MEMBER: '부원',
  TEACHER: '선생님',
  DEV: '개발자',
  ADMIN: '관리자',
};

export function AccountsPage() {
  const { user: me } = useAuth();
  const isAdmin = me?.role === 'ADMIN';
  // 칭호·동아리 담당 지정은 서버에서 메인 관리자(isRootAdmin)만 허용한다.
  const isRootAdmin = !!me?.isRootAdmin;
  const [query, setQuery] = useState('');
  const [users, setUsers] = useState<AdminUser[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [banReason, setBanReason] = useState<Record<string, string>>({});
  const [customTitles, setCustomTitles] = useState<Record<string, string>>({});

  function load() {
    api
      .get<AdminUser[]>(`/admin/users/search?q=${encodeURIComponent(query)}`)
      .then(setUsers)
      .catch(() => setError('계정 목록을 불러오지 못했습니다.'));
  }

  useEffect(() => {
    api
      .get<AdminUser[]>('/admin/users/search?q=')
      .then(setUsers)
      .catch(() => setError('계정 목록을 불러오지 못했습니다.'));
  }, []);

  async function ban(id: string) {
    setBusyId(id);
    setError(null);
    try {
      await api.post(`/admin/users/${id}/ban`, { reason: banReason[id] ?? '' });
      load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '정지에 실패했습니다.');
    } finally {
      setBusyId(null);
    }
  }

  async function unban(id: string) {
    setBusyId(id);
    setError(null);
    try {
      await api.post(`/admin/users/${id}/unban`);
      load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '정지 해제에 실패했습니다.');
    } finally {
      setBusyId(null);
    }
  }

  async function removeAccount(id: string, username: string) {
    if (
      !window.confirm(
        `${username} 계정을 완전히 삭제할까요?\n제출 기록·댓글 등 모든 활동이 함께 삭제되며 되돌릴 수 없습니다.`,
      )
    )
      return;
    setBusyId(id);
    setError(null);
    try {
      await api.delete(`/admin/users/${id}`);
      load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '계정 삭제에 실패했습니다.');
    } finally {
      setBusyId(null);
    }
  }

  async function setRole(id: string, username: string, role: Role) {
    if (!window.confirm(`${username} 계정의 권한을 '${ROLE_LABEL[role]}'(으)로 변경할까요?`)) {
      load(); // 취소 시 select 표시를 원래 값으로 되돌리기 위해 다시 불러온다
      return;
    }
    setBusyId(id);
    setError(null);
    try {
      await api.post(`/admin/users/${id}/role`, { role });
      load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '권한 변경에 실패했습니다.');
      load();
    } finally {
      setBusyId(null);
    }
  }

  async function setClubManager(id: string, username: string, enabled: boolean) {
    const action = enabled ? '동아리 담당(일정 승인·시험범위 편집)으로 지정' : '동아리 담당에서 해제';
    if (!window.confirm(`${username} 계정을 ${action}할까요?`)) return;
    setBusyId(id);
    setError(null);
    try {
      await api.put(`/admin/users/${id}/club-manager`, { enabled });
      load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '동아리 담당 변경에 실패했습니다.');
    } finally {
      setBusyId(null);
    }
  }

  async function setCustomTitle(id: string) {
    setBusyId(id);
    setError(null);
    try {
      await api.put(`/admin/users/${id}/custom-title`, { title: customTitles[id] ?? '' });
      load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '칭호 변경에 실패했습니다.');
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          load();
        }}
        className="flex items-center gap-2"
      >
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="username 또는 email로 검색"
          className="w-64 rounded border border-ink-500 bg-white px-3 py-2 text-sm outline-none focus:border-[var(--color-brand)]"
        />
        <button
          type="submit"
          className="rounded border border-ink-500 px-3 py-2 text-sm hover:border-[var(--color-brand)]"
        >
          검색
        </button>
      </form>

      {error && <p className="mt-3 text-xs text-[var(--color-wa)]">{error}</p>}

      {users && users.length === 0 && <p className="mt-8 text-sm text-fg-muted">결과가 없습니다.</p>}

      {users && users.length > 0 && (
        <table className="mt-4 w-full border-collapse text-left text-[13px]">
          <thead>
            <tr className="bg-ink-700 text-fg-muted">
              <th className="w-24 border border-ink-600 px-2 py-1.5 font-medium">이름</th>
              <th className="border border-ink-600 px-2 py-1.5 font-medium">username</th>
              <th className="border border-ink-600 px-2 py-1.5 font-medium">email</th>
              <th className="w-16 border border-ink-600 px-2 py-1.5 font-medium">권한</th>
              <th className="w-44 border border-ink-600 px-2 py-1.5 font-medium">커스텀 칭호</th>
              <th className="w-20 border border-ink-600 px-2 py-1.5 text-center font-medium">동아리 담당</th>
              <th className="w-20 border border-ink-600 px-2 py-1.5 text-center font-medium">레이팅</th>
              <th className="w-24 border border-ink-600 px-2 py-1.5 font-medium">상태</th>
              <th className="border border-ink-600 px-2 py-1.5 font-medium">조치</th>
            </tr>
          </thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id}>
                <td className="border border-ink-600 px-2 py-1.5 font-medium">{u.name ?? '-'}</td>
                <td className="border border-ink-600 px-2 py-1.5 font-medium">{u.username}</td>
                <td className="border border-ink-600 px-2 py-1.5 text-fg-muted">{u.email}</td>
                <td className="border border-ink-600 px-2 py-1.5 text-fg-muted">{ROLE_LABEL[u.role] ?? u.role}</td>
                <td className="border border-ink-600 px-2 py-1.5">
                  <div className="flex items-center gap-1">
                    <input
                      value={customTitles[u.id] ?? u.customTitle ?? ''}
                      onChange={(e) => setCustomTitles((prev) => ({ ...prev, [u.id]: e.target.value }))}
                      maxLength={20}
                      placeholder="칭호 없음"
                      disabled={!isRootAdmin}
                      className="min-w-0 flex-1 rounded border border-ink-500 px-1.5 py-1 text-xs outline-none focus:border-[var(--color-brand)]"
                    />
                    <button
                      type="button"
                      onClick={() => setCustomTitle(u.id)}
                      disabled={!isRootAdmin || busyId === u.id}
                      className="rounded border border-ink-500 px-2 py-1 text-xs hover:border-[var(--color-brand)] disabled:opacity-60"
                    >
                      저장
                    </button>
                  </div>
                  {!isRootAdmin && <span className="mt-1 block text-[10px] text-fg-muted">메인 관리자 전용</span>}
                </td>
                <td className="border border-ink-600 px-2 py-1.5 text-center">
                  <input
                    type="checkbox"
                    checked={u.isClubManager}
                    disabled={!isRootAdmin || busyId === u.id}
                    onChange={(e) => setClubManager(u.id, u.username, e.target.checked)}
                    aria-label={`${u.username} 동아리 담당`}
                  />
                </td>
                <td className="border border-ink-600 px-2 py-1.5 text-center text-fg-muted">{u.rating}</td>
                <td
                  className={`border border-ink-600 px-2 py-1.5 font-bold ${
                    u.banned ? 'text-[var(--color-wa)]' : 'text-[var(--color-ac)]'
                  }`}
                >
                  {u.banned ? `정지됨${u.bannedReason ? ` (${u.bannedReason})` : ''}` : '활성'}
                </td>
                <td className="border border-ink-600 px-2 py-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {me?.username === u.username ? (
                      <span className="text-xs text-fg-muted">본인 계정</span>
                    ) : isAdmin ? (
                      <select
                        value={u.role}
                        disabled={busyId === u.id}
                        onChange={(e) => setRole(u.id, u.username, e.target.value as Role)}
                        className="rounded border border-ink-500 bg-white px-1.5 py-1 text-xs outline-none focus:border-[var(--color-brand)] disabled:opacity-60"
                      >
                        <option value="USER">일반</option>
                        <option value="MEMBER">부원</option>
                        <option value="TEACHER">선생님</option>
                        <option value="DEV">개발자</option>
                        <option value="ADMIN">관리자</option>
                      </select>
                    ) : (
                      // 선생님은 권한 변경 화면 자체가 없다("완전한 관리자 권한은 아님") - 표시만.
                      <span className="text-xs text-fg-muted">{ROLE_LABEL[u.role]}</span>
                    )}
                    {/* 선생님은 학생(일반/부원) 계정만 정지/해제할 수 있다 - 다른 선생님/관리자는 손댈 수 없음(백엔드도 동일하게 막음) */}
                    {u.role !== 'ADMIN' &&
                      (isAdmin || u.role !== 'TEACHER') &&
                      (u.banned ? (
                        <button
                          onClick={() => unban(u.id)}
                          disabled={busyId === u.id}
                          className="rounded border border-ink-500 px-2 py-1 text-xs hover:border-[var(--color-brand)] disabled:opacity-60"
                        >
                          정지 해제
                        </button>
                      ) : (
                        <>
                          <input
                            value={banReason[u.id] ?? ''}
                            onChange={(e) => setBanReason((prev) => ({ ...prev, [u.id]: e.target.value }))}
                            placeholder="정지 사유"
                            className="w-32 rounded border border-ink-500 px-1.5 py-1 text-xs outline-none focus:border-[var(--color-brand)]"
                          />
                          <button
                            onClick={() => ban(u.id)}
                            disabled={busyId === u.id}
                            className="rounded border border-[var(--color-wa)] px-2 py-1 text-xs font-bold text-[var(--color-wa)] hover:bg-[var(--color-wa)]/10 disabled:opacity-60"
                          >
                            정지
                          </button>
                        </>
                      ))}
                    {/* 계정 삭제는 관리자 전용(백엔드도 ADMIN만 허용) */}
                    {isAdmin && u.role !== 'ADMIN' && (
                      <button
                        onClick={() => removeAccount(u.id, u.username)}
                        disabled={busyId === u.id}
                        className="rounded bg-[var(--color-wa)] px-2 py-1 text-xs font-bold text-white hover:opacity-85 disabled:opacity-60"
                      >
                        삭제
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
