// 컴포넌트 파일(AccessGate.tsx)에 상수·함수를 같이 두면 Fast Refresh가 동작하지 않아 분리했다.

/**
 * 페이지를 통째로 막을 때 쓰는 문구. 홈페이지(js/gate.js)와 문구를 맞춘다.
 * 제목뿐 아니라 아래 설명도 상황(등급 + 로그인 여부)마다 다르게 안내한다.
 *   login      - 로그인만 하면 되는 페이지
 *   memberAnon - 부원 전용인데 아직 로그인조차 안 한 경우
 *   member     - 부원 전용인데 로그인은 했지만 부원이 아닌 경우
 */
export const GATE_TEXT = {
  login: {
    title: '일반 회원 전용 공간입니다',
    message: '로그인한 회원만 이용할 수 있는 페이지입니다. 로그인 후 다시 시도해주세요.',
  },
  memberAnon: {
    title: '동아리 회원 전용 공간입니다',
    message: '동아리 부원만 볼 수 있는 페이지입니다. 부원 계정으로 로그인해주세요.',
  },
  member: {
    title: '동아리 회원 전용 공간입니다',
    message: '동아리 부원만 볼 수 있는 페이지입니다. 관리자에게 부원 등록을 요청해주세요.',
  },
} as const;

/** 버튼만 막을 때 쓰는 문구("제출하려면 로그인하세요"처럼 버튼 자리에 대신 표시). */
export function loginHint(action: string) {
  return `${action}하려면 로그인하세요`;
}
