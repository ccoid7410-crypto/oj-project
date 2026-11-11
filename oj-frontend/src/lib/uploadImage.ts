/** 이미지 파일 하나를 올리고 접근 URL을 돌려준다. 편집기(공용)가 이 함수를 받아서 쓴다. */
export async function uploadImage(file: File): Promise<string> {
  const formData = new FormData();
  formData.append('image', file);

  const token = localStorage.getItem('oj_token');
  const res = await fetch('/api/uploads/image', {
    method: 'POST',
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: formData,
  });
  if (!res.ok) {
    // 편집기(markdown-editor.js)가 userMessage를 그대로 보여준다(용량 한도 안내 등).
    const body = (await res.json().catch(() => null)) as { message?: unknown } | null;
    const error = new Error('Upload failed') as Error & { userMessage?: string };
    if (typeof body?.message === 'string') error.userMessage = body.message;
    throw error;
  }

  const data = await res.json();
  return data.url as string;
}
