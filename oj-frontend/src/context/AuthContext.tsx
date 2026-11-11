import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, ApiError } from '../api/client';
import { resetSocket } from '../lib/socket';
import { setTheme } from '../lib/theme';
import type { User } from '../api/types';

interface AuthContextValue {
  user: User | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<void>;
  signup: (
    email: string,
    username: string,
    name: string,
    password: string,
    studentId?: string,
  ) => Promise<{ message: string }>;
  verifyEmail: (token: string, password: string) => Promise<void>;
  logout: () => void;
  refreshUser: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  // 계정에 저장된 테마를 이 기기에도 적용한다(계정 값이 로컬 선택보다 우선).
  function adoptUser(u: User) {
    setUser(u);
    if (u.theme) setTheme(u.theme);
  }

  useEffect(() => {
    const token = localStorage.getItem('oj_token');
    if (!token) {
      setLoading(false);
      return;
    }
    api
      .get<User>('/users/me')
      .then((u) => {
        // 이 요청이 떠 있는 동안 login/signup-verify 등으로 토큰이 이미 바뀌었을 수 있다.
        // 그 사이 값이 바뀌었으면(=더 최신 로그인이 있었으면) 이 응답으로 덮어쓰지 않는다.
        if (localStorage.getItem('oj_token') === token) adoptUser(u);
      })
      .catch((err) => {
        // 토큰이 실제로 무효(401)일 때만 로그아웃시킨다. 서버가 잠깐 죽어 있거나(배포 중)
        // 네트워크 오류일 때까지 토큰을 지우면, 배포를 누르자마자 로그아웃되는 문제가 생긴다.
        const status = err instanceof ApiError ? err.status : 0;
        if (status === 401 && localStorage.getItem('oj_token') === token) {
          localStorage.removeItem('oj_token');
        }
      })
      .finally(() => setLoading(false));
  }, []);

  async function login(email: string, password: string) {
    // identifier: 전체 이메일 / 이메일 아이디(cbsh12345, 도메인 자동 완성) / 사용자명 모두 허용
    const res = await api.post<{ accessToken: string; user: User }>('/auth/login', {
      identifier: email,
      password,
    });
    localStorage.setItem('oj_token', res.accessToken);
    resetSocket(); // 새 토큰으로 소켓 재연결(WS 인증 핸드셰이크)
    adoptUser(res.user);
  }

  async function signup(
    email: string,
    username: string,
    name: string,
    password: string,
    studentId?: string,
  ) {
    // 이메일 인증 전에는 토큰이 발급되지 않는다. 안내 메시지만 반환하고 로그인 상태로 만들지 않는다.
    return api.post<{ requiresEmailVerification: true; message: string }>('/auth/signup', {
      email,
      username,
      name,
      password,
      studentId: studentId || undefined,
    });
  }

  async function verifyEmail(token: string, password: string) {
    const res = await api.post<{ accessToken: string; user: User }>('/auth/verify-email', {
      token,
      password,
    });
    localStorage.setItem('oj_token', res.accessToken);
    resetSocket();
    setUser(res.user);
  }

  function logout() {
    localStorage.removeItem('oj_token');
    resetSocket(); // 인증 안 된 소켓으로 되돌린다(로그아웃 후 남의 알림 수신 방지)
    setUser(null);
  }

  async function refreshUser() {
    if (!localStorage.getItem('oj_token')) return;
    const me = await api.get<User>('/users/me');
    setUser(me);
  }

  return (
    <AuthContext.Provider value={{ user, loading, login, signup, verifyEmail, logout, refreshUser }}>
      {children}
    </AuthContext.Provider>
  );
}

// oxlint-disable-next-line react/only-export-components -- provider와 hook은 하나의 context 계약이다.
export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth는 AuthProvider 내부에서만 사용할 수 있습니다.');
  return ctx;
}
