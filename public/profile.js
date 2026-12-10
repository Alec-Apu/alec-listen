const $ = selector => document.querySelector(selector);
let fallbackBackground = '';
const systemTheme = matchMedia('(prefers-color-scheme: light)');
let selectedTheme = 'system';
function resolveTheme() {
  document.documentElement.dataset.theme = selectedTheme === 'system' ? (systemTheme.matches ? 'light' : 'dark') : selectedTheme;
}
systemTheme.addEventListener('change', resolveTheme);

export function applyAppearance(user) {
  const wallpaper = $('#wallpaper');
  if (!fallbackBackground) fallbackBackground = wallpaper.style.backgroundImage;
  selectedTheme = user?.theme || 'system'; resolveTheme();
  const existing = wallpaper.querySelector('video');
  if (user?.background && user.backgroundType === 'video') {
    const src = new URL(user.background, location.origin).href;
    if (!existing || existing.src !== src) {
      existing?.remove();
      const video = document.createElement('video');
      video.src = src; video.autoplay = true; video.muted = true; video.defaultMuted = true;
      video.loop = true; video.playsInline = true; video.setAttribute('playsinline', '');
      video.setAttribute('aria-hidden', 'true'); video.preload = 'metadata';
      wallpaper.append(video); video.play().catch(() => {});
    }
    wallpaper.style.backgroundImage = fallbackBackground;
  } else {
    existing?.remove();
    wallpaper.style.backgroundImage = user?.background ? `url(${JSON.stringify(user.background)})` : fallbackBackground;
  }
}

export function initializeProfile({ api, getUser, updateUser, toast, logout, secureChange }) {
  const dialog = $('#profileDialog');
  let selectedSection = 'information';
  let busy = false, codeTimer;
  const message = (value = '', error = false) => {
    $('#profileFeedback').textContent = value;
    $('#profileFeedback').classList.toggle('error', error);
  };
  function render() {
    const user = getUser();
    if (!user) return;
    $('#profileAvatar').src = user.avatar || './assets/avatar.png';
    $('#profileNameLabel').textContent = user.name;
    $('#profileEmailLabel').textContent = user.email;
    $('#profileName').value = user.name;
    $('#currentEmail').textContent = user.email;
    for (const radio of document.querySelectorAll('input[name="profileTheme"]')) radio.checked = radio.value === user.theme;
    const preview = $('#backgroundPreview'); preview.replaceChildren();
    if (user.background) {
      const media = document.createElement(user.backgroundType === 'video' ? 'video' : 'img');
      media.src = user.background;
      if (user.backgroundType === 'video') { media.controls = true; media.muted = true; media.playsInline = true; media.preload = 'metadata'; }
      else media.alt = '当前自定义背景';
      preview.append(media);
    } else {
      const image = document.createElement('img'); image.src = './assets/background2.jpg'; image.alt = '默认随机背景示例'; preview.append(image);
    }
    $('#backgroundMode').textContent = user.background ? (user.backgroundType === 'video' ? '已启用动态视频背景 · 静音循环' : '已启用自定义背景') : '默认壁纸 · 刷新时随机更换';
  }
  function section(name) {
    selectedSection = name; message();
    $('.profile-main').scrollTop = 0;
    for (const item of document.querySelectorAll('[data-profile-section]')) {
      const active = item.dataset.profileSection === name; item.classList.toggle('active', active); item.setAttribute('aria-selected', String(active));
    }
    for (const panel of document.querySelectorAll('[data-profile-panel]')) panel.hidden = panel.dataset.profilePanel !== name;
  }
  async function perform(action, success) {
    if (busy) return;
    busy = true; message('正在保存…');
    for (const button of dialog.querySelectorAll('button[type="submit"],.upload-label')) button.classList.add('busy');
    try {
      const result = await action();
      if (result.user) updateUser(result.user);
      message(success || result.message || '设置已保存'); render();
      return result;
    } catch (error) { message(error.message, true); }
    finally {
      busy = false;
      for (const button of dialog.querySelectorAll('button[type="submit"],.upload-label')) button.classList.remove('busy');
    }
  }
  for (const item of document.querySelectorAll('[data-profile-section]')) item.onclick = () => section(item.dataset.profileSection);
  $('#closeProfile').onclick = () => dialog.close();
  dialog.addEventListener('close', () => {
    for (const input of dialog.querySelectorAll('input[type="password"]')) input.value = '';
    $('#newEmailCode').value = '';
  });
  $('#profileForm').onsubmit = event => { event.preventDefault(); perform(() => api('/account/profile', { name: $('#profileName').value.trim() }), '名称已更新'); };
  for (const kind of ['avatar', 'background']) {
    const input = $(kind === 'avatar' ? '#avatarFile' : '#backgroundFile');
    input.onchange = async () => {
      const file = input.files[0]; if (!file) return;
      const limit = (kind === 'avatar' ? 5 : 30) * 1024 * 1024;
      if (file.size > limit) { message(kind === 'avatar' ? '头像不能超过 5 MB' : '背景不能超过 30 MB', true); input.value = ''; return; }
      await perform(async () => {
        const body = new FormData(); body.append('file', file);
        const response = await fetch(new URL('api/account/media/' + kind, new URL('./', location.href)), { method: 'POST', body });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || '上传失败，请重试');
        return data;
      }, kind === 'avatar' ? '头像已更新' : '背景已更新');
      input.value = '';
    };
  }
  for (const radio of document.querySelectorAll('input[name="profileTheme"]')) radio.onchange = async () => {
    const theme = radio.value;
    selectedTheme = theme; resolveTheme();
    const result = await perform(() => api('/account/preferences', { theme }), '主题已保存');
    if (!result) { applyAppearance(getUser()); render(); }
  };
  $('#resetBackground').onclick = () => perform(() => api('/account/preferences', { resetBackground: true }), '已恢复默认随机壁纸');
  $('#passwordForm').onsubmit = async event => {
    event.preventDefault();
    if ($('#newPassword').value !== $('#confirmPassword').value) { message('两次输入的新密码不一致', true); return; }
    const result = await perform(() => api('/account/password', { currentPassword: $('#oldPassword').value, newPassword: $('#newPassword').value }), '密码已更新，其他设备的登录已退出');
    if (result) { $('#passwordForm').reset(); secureChange(); }
  };
  $('#sendNewEmailCode').onclick = async () => {
    if (!$('#newEmail').reportValidity() || !$('#emailPassword').reportValidity()) return;
    $('#sendNewEmailCode').disabled = true;
    const result = await perform(() => api('/account/email/code', { email: $('#newEmail').value.trim(), currentPassword: $('#emailPassword').value }), '验证码已发送至新邮箱，10 分钟内有效');
    if (!result) { $('#sendNewEmailCode').disabled = false; return; }
    let remaining = 60; clearInterval(codeTimer);
    $('#sendNewEmailCode').textContent = remaining + ' 秒后重发';
    codeTimer = setInterval(() => {
      remaining--; $('#sendNewEmailCode').textContent = remaining + ' 秒后重发';
      if (remaining <= 0) { clearInterval(codeTimer); $('#sendNewEmailCode').textContent = '发送验证码'; $('#sendNewEmailCode').disabled = false; }
    }, 1000);
  };
  $('#emailForm').onsubmit = async event => {
    event.preventDefault();
    const result = await perform(() => api('/account/email', { email: $('#newEmail').value.trim(), code: $('#newEmailCode').value, currentPassword: $('#emailPassword').value }), '邮箱已更新，下次请使用新邮箱登录');
    if (result) { $('#emailForm').reset(); secureChange(); }
  };
  $('#profileLogout').onclick = async () => { if (busy) return; await logout(); if (!getUser()) dialog.close(); };
  return () => { render(); section(selectedSection); if (!dialog.open) dialog.showModal(); };
}
