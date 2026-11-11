const achievementList = document.getElementById("achievement-list");
const achievementFormSection = document.getElementById("achievement-form-section");
const achievementForm = document.getElementById("achievement-form");
const formMessage = document.getElementById("achievement-form-message");
const TYPE_LABELS = { PARTICIPATION: "출전", FINALIST: "본선 진출", AWARD: "수상" };

function achievementHeaders(json = false) {
  const token = localStorage.getItem("oj_token");
  return { ...(json ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) };
}

function renderAchievements(items) {
  const counts = { PARTICIPATION: 0, FINALIST: 0, AWARD: 0 };
  items.forEach((item) => { counts[item.type] += 1; });
  document.getElementById("participation-count").textContent = counts.PARTICIPATION;
  document.getElementById("finalist-count").textContent = counts.FINALIST;
  document.getElementById("award-count").textContent = counts.AWARD;
  achievementList.replaceChildren();
  if (!items.length) {
    const empty = document.createElement("p");
    empty.className = "achievement-empty";
    empty.textContent = "아직 등록된 성과 기록이 없습니다.";
    achievementList.appendChild(empty);
    return;
  }
  items.forEach((item) => {
    const card = document.createElement("article");
    card.className = `achievement-record achievement-record-${item.type.toLowerCase()}`;
    const meta = document.createElement("p");
    meta.className = "achievement-record-meta";
    meta.textContent = `${item.year} · ${TYPE_LABELS[item.type]} · ${item.username}`;
    const title = document.createElement("h3");
    title.textContent = item.contestName;
    card.append(meta, title);
    if (item.award) { const award = document.createElement("p"); award.className = "achievement-record-award"; award.textContent = item.award; card.appendChild(award); }
    if (item.detail) { const detail = document.createElement("p"); detail.className = "achievement-record-detail"; detail.textContent = item.detail; card.appendChild(detail); }
    const token = localStorage.getItem("oj_token");
    if (token) {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "achievement-delete";
      remove.textContent = "삭제";
      remove.addEventListener("click", () => deleteAchievement(item.id));
      card.appendChild(remove);
    }
    achievementList.appendChild(card);
  });
}

async function loadAchievements() {
  try {
    const response = await fetch("/api/achievements");
    if (!response.ok) throw new Error();
    renderAchievements(await response.json());
  } catch { achievementList.replaceChildren(Object.assign(document.createElement("p"), { className: "achievement-empty", textContent: "성과 기록을 불러오지 못했습니다." })); }
}

async function deleteAchievement(id) {
  if (!window.confirm("이 성과 기록을 삭제할까요?")) return;
  const response = await fetch(`/api/achievements/${encodeURIComponent(id)}`, { method: "DELETE", headers: achievementHeaders() });
  if (!response.ok) { window.alert("삭제하지 못했습니다."); return; }
  loadAchievements();
}

achievementForm?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const formData = new FormData(achievementForm);
  const payload = Object.fromEntries(formData.entries());
  payload.year = Number(payload.year);
  formMessage.textContent = "등록하는 중...";
  const response = await fetch("/api/achievements", { method: "POST", headers: achievementHeaders(true), body: JSON.stringify(payload) });
  if (!response.ok) { formMessage.textContent = "등록하지 못했습니다. 입력 내용을 확인해주세요."; return; }
  achievementForm.reset();
  formMessage.textContent = "성과 기록을 등록했습니다.";
  loadAchievements();
});

window.clubProfileReady?.then((profile) => {
  if (profile?.role === "MEMBER" || profile?.role === "ADMIN") achievementFormSection.hidden = false;
});

loadAchievements();