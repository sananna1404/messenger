/* ═══════════════════════════════════════════════════════
   Messenger — Frontend Logic
   ═══════════════════════════════════════════════════════ */

// ── Глобальное состояние ─────────────────────────────────
const state = {
    user: null,
    chats: [],
    currentChat: null,
    messages: [],
    users: [],
    typingTimers: {},
    contextMessage: null,
    selectedGroupMembers: new Set(),
    isMobile: window.innerWidth <= 768
};

// ── Socket.IO ────────────────────────────────────────────
const socket = io();

socket.on('connect', () => {
    console.log('🔌 Подключено к серверу');
});

socket.on('new_message', (msg) => {
    // Добавляем сообщение, если это текущий чат
    if (state.currentChat && msg.chat_id === state.currentChat.id) {
        state.messages.push(msg);
        renderMessage(msg);
        scrollToBottom();
    }
    // Обновляем превью в списке чатов
    updateChatPreview(msg);
});

socket.on('message_deleted', (data) => {
    if (state.currentChat && data.chat_id === state.currentChat.id) {
        const el = document.querySelector(`[data-msg-id="${data.message_id}"] .msg-text`);
        if (el) {
            el.textContent = '🗑 Сообщение удалено';
            el.style.opacity = '0.5';
            el.style.fontStyle = 'italic';
        }
    }
});

socket.on('message_edited', (msg) => {
    if (state.currentChat && msg.chat_id === state.currentChat.id) {
        const el = document.querySelector(`[data-msg-id="${msg.id}"] .msg-text`);
        if (el) el.textContent = msg.content;
        const edited = document.querySelector(`[data-msg-id="${msg.id}"] .msg-edited`);
        if (edited) edited.style.display = 'inline';
    }
});

socket.on('user_online', (data) => {
    updateUserStatus(data.user_id, true);
    if (state.currentChat) updateChatStatus();
});

socket.on('user_offline', (data) => {
    updateUserStatus(data.user_id, false);
    if (state.currentChat) updateChatStatus();
});

socket.on('user_typing', (data) => {
    if (state.currentChat && data.chat_id === state.currentChat.id) {
        showTypingIndicator(data.username, data.is_typing);
    }
});

// ── Инициализация ────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
    // Загружаем данные пользователя из шаблона
    try {
        const res = await fetch('/api/users/me');
        const data = await res.json();
        state.user = data.user;
        updateMyProfile();
        loadChats();
        loadUsers();
    } catch (e) {
        window.location.href = '/';
    }

    // Закрытие контекстного меню
    document.addEventListener('click', () => {
        document.getElementById('contextMenu').classList.remove('show');
    });

    // Адаптив
    window.addEventListener('resize', () => {
        state.isMobile = window.innerWidth <= 768;
    });
});

// ── Профиль текущего пользователя ────────────────────────
function updateMyProfile() {
    const avatar = document.getElementById('myAvatar');
    avatar.style.background = state.user.avatar_color;
    avatar.textContent = state.user.username[0];
    document.getElementById('myName').textContent = state.user.username;
}

// ── Загрузка чатов ───────────────────────────────────────
async function loadChats() {
    try {
        const res = await fetch('/api/chats');
        const data = await res.json();
        state.chats = data.chats;
        renderChatList();
    } catch (e) {
        console.error('Ошибка загрузки чатов:', e);
    }
}

function renderChatList() {
    const container = document.getElementById('chatList');
    const search = document.getElementById('searchInput').value.toLowerCase();
    
    const filtered = state.chats.filter(c => 
        c.name.toLowerCase().includes(search)
    );

    container.innerHTML = filtered.map(chat => {
        const isActive = state.currentChat && state.currentChat.id === chat.id;
        const lastMsg = chat.last_message;
        const preview = lastMsg 
            ? (chat.is_group 
                ? `<span class="preview-user">${lastMsg.username}:</span> ${truncate(lastMsg.content, 30)}`
                : truncate(lastMsg.content, 40))
            : 'Нет сообщений';
        const time = lastMsg ? lastMsg.created_at : '';

        return `
            <div class="chat-item ${isActive ? 'active' : ''}" onclick="openChat(${chat.id})">
                <div class="avatar avatar-sm" style="background:${chat.avatar_color}">
                    ${chat.name[0]}
                    ${!chat.is_group && chat.members.length > 0 && chat.members.find(m => m.id !== state.user.id)?.is_online 
                        ? '<div class="online-dot online-dot-sm"></div>' : ''}
                </div>
                <div class="chat-item-info">
                    <div class="chat-item-top">
                        <div class="chat-item-name">${escapeHtml(chat.name)}</div>
                        <div class="chat-item-time">${time}</div>
                    </div>
                    <div class="chat-item-preview">${preview}</div>
                </div>
            </div>
        `;
    }).join('');
}

function filterChats() {
    renderChatList();
}

function updateChatPreview(msg) {
    const chat = state.chats.find(c => c.id === msg.chat_id);
    if (chat) {
        chat.last_message = msg;
        renderChatList();
    }
}

// ── Открытие чата ────────────────────────────────────────
async function openChat(chatId) {
    const chat = state.chats.find(c => c.id === chatId);
    if (!chat) return;

    state.currentChat = chat;

    // Показываем чат на мобильных
    if (state.isMobile) {
        document.getElementById('sidebar').classList.add('hidden');
    }

    // Обновляем шапку
    document.getElementById('emptyState').style.display = 'none';
    document.getElementById('chatView').style.display = 'flex';
    
    const otherMember = chat.members.find(m => m.id !== state.user.id);
    document.getElementById('chatAvatar').style.background = chat.avatar_color;
    document.getElementById('chatAvatar').textContent = chat.name[0];
    document.getElementById('chatTitle').textContent = chat.name;
    
    updateChatStatus();

    // Загружаем сообщения
    try {
        const res = await fetch(`/api/chats/${chatId}/messages`);
        const data = await res.json();
        state.messages = data.messages;
        renderMessages();
        scrollToBottom(true);
    } catch (e) {
        console.error('Ошибка загрузки сообщений:', e);
    }

    // Подключаемся к комнате
    socket.emit('join_chat', { chat_id: chatId });

    // Обновляем активный чат в списке
    renderChatList();

    // Фокус на поле ввода
    document.getElementById('messageInput').focus();
}

function updateChatStatus() {
    if (!state.currentChat) return;
    const other = state.currentChat.members.find(m => m.id !== state.user.id);
    const statusEl = document.getElementById('chatStatus');
    
    if (state.currentChat.is_group) {
        const online = state.currentChat.members.filter(m => m.id !== state.user.id && m.is_online).length;
        const total = state.currentChat.members.length - 1;
        statusEl.textContent = `${online} в сети из ${total}`;
        statusEl.className = 'chat-status';
    } else if (other) {
        statusEl.textContent = other.is_online ? 'в сети' : 'не в сети';
        statusEl.className = 'chat-status' + (other.is_online ? '' : ' offline');
    }
}

function goBack() {
    document.getElementById('sidebar').classList.remove('hidden');
    document.getElementById('chatView').style.display = 'none';
    document.getElementById('emptyState').style.display = 'flex';
    state.currentChat = null;
}

// ── Рендер сообщений ────────────────────────────────────
function renderMessages() {
    const container = document.getElementById('messagesList');
    container.innerHTML = '';
    
    let lastDate = '';
    state.messages.forEach(msg => {
        const msgDate = new Date(msg.created_at_full).toLocaleDateString('ru-RU');
        if (msgDate !== lastDate) {
            lastDate = msgDate;
            const sep = document.createElement('div');
            sep.className = 'date-separator';
            sep.innerHTML = `<span>${formatDate(msg.created_at_full)}</span>`;
            container.appendChild(sep);
        }
        
        const el = createMessageElement(msg);
        container.appendChild(el);
    });
}

function renderMessage(msg) {
    const container = document.getElementById('messagesList');
    const el = createMessageElement(msg);
    container.appendChild(el);
}

function createMessageElement(msg) {
    const isOwn = msg.user_id === state.user.id;
    const div = document.createElement('div');
    div.className = `message-group ${isOwn ? 'outgoing' : 'incoming'}`;
    div.setAttribute('data-msg-id', msg.id);

    const showSender = !isOwn && state.currentChat?.is_group;

    div.innerHTML = `
        ${!isOwn ? `<div class="msg-avatar">
            <div class="avatar avatar-xs" style="background:${msg.avatar_color}">${msg.username[0]}</div>
        </div>` : ''}
        <div class="message-bubble" oncontextmenu="showContextMenu(event, ${msg.id}, ${isOwn})">
            ${showSender ? `<div class="msg-sender">${escapeHtml(msg.username)}</div>` : ''}
            <div class="msg-text">${escapeHtml(msg.content)}</div>
            <div class="msg-meta">
                ${msg.is_edited ? '<span class="msg-edited">изменено</span>' : ''}
                <span class="msg-time">${msg.created_at}</span>
            </div>
            ${isOwn ? `<div class="msg-actions">
                <button onclick="startEditMessage(${msg.id})" title="Редактировать">✏️</button>
                <button onclick="confirmDeleteMessage(${msg.id})" title="Удалить">🗑</button>
            </div>` : ''}
        </div>
    `;
    return div;
}

function formatDate(isoStr) {
    const date = new Date(isoStr);
    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);

    if (date.toDateString() === today.toDateString()) return 'Сегодня';
    if (date.toDateString() === yesterday.toDateString()) return 'Вчера';
    return date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
}

function scrollToBottom(instant = false) {
    const container = document.getElementById('messagesContainer');
    if (instant) {
        container.scrollTop = container.scrollHeight;
    } else {
        container.scrollTo({
            top: container.scrollHeight,
            behavior: 'smooth'
        });
    }
}

// ── Отправка сообщений ───────────────────────────────────
function sendMessage() {
    const input = document.getElementById('messageInput');
    const content = input.value.trim();
    if (!content || !state.currentChat) return;

    socket.emit('send_message', {
        chat_id: state.currentChat.id,
        content: content
    });

    input.value = '';
    input.style.height = 'auto';
    input.focus();

    // Останавливаем индикатор набора
    socket.emit('typing', { chat_id: state.currentChat.id, is_typing: false });
}

function handleKeyDown(e) {
    if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendMessage();
    }
}

function autoResize(textarea) {
    textarea.style.height = 'auto';
    textarea.style.height = Math.min(textarea.scrollHeight, 120) + 'px';

    // Индикатор набора
    if (state.currentChat) {
        socket.emit('typing', { chat_id: state.currentChat.id, is_typing: true });
        
        clearTimeout(state.typingTimers[state.currentChat.id]);
        state.typingTimers[state.currentChat.id] = setTimeout(() => {
            socket.emit('typing', { chat_id: state.currentChat.id, is_typing: false });
        }, 2000);
    }
}

// ── Индикатор набора ─────────────────────────────────────
function showTypingIndicator(username, isTyping) {
    const el = document.getElementById('typingIndicator');
    const text = document.getElementById('typingText');
    
    if (isTyping) {
        el.style.display = 'flex';
        text.textContent = `${username} печатает...`;
    } else {
        el.style.display = 'none';
    }
}

// ── Контекстное меню сообщений ───────────────────────────
function showContextMenu(e, msgId, isOwn) {
    if (!isOwn) return;
    e.preventDefault();
    
    state.contextMessage = msgId;
    const menu = document.getElementById('contextMenu');
    menu.style.left = e.clientX + 'px';
    menu.style.top = e.clientY + 'px';
    menu.classList.add('show');
}

function startEditMessage(msgId) {
    const msg = state.messages.find(m => m.id === msgId);
    if (!msg) return;
    
    const newContent = prompt('Редактировать сообщение:', msg.content);
    if (newContent && newContent.trim()) {
        fetch(`/api/messages/${msgId}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: newContent.trim() })
        });
    }
}

function confirmDeleteMessage(msgId) {
    if (confirm('Удалить сообщение?')) {
        fetch(`/api/messages/${msgId}`, { method: 'DELETE' });
    }
}

function editMessage() {
    if (state.contextMessage) startEditMessage(state.contextMessage);
    document.getElementById('contextMenu').classList.remove('show');
}

function deleteMessage() {
    if (state.contextMessage) confirmDeleteMessage(state.contextMessage);
    document.getElementById('contextMenu').classList.remove('show');
}

// ── Загрузка пользователей ───────────────────────────────
async function loadUsers() {
    try {
        const res = await fetch('/api/users');
        const data = await res.json();
        state.users = data.users;
    } catch (e) {
        console.error('Ошибка загрузки пользователей:', e);
    }
}

// ── Обновление статусов ──────────────────────────────────
function updateUserStatus(userId, isOnline) {
    // Обновляем в списке пользователей
    const user = state.users.find(u => u.id === userId);
    if (user) user.is_online = isOnline;

    // Обновляем в чатах
    state.chats.forEach(chat => {
        const member = chat.members.find(m => m.id === userId);
        if (member) member.is_online = isOnline;
    });
}

// ── Модальные окна ───────────────────────────────────────
function showNewChat() {
    state.selectedGroupMembers.clear();
    renderUserLists();
    openModal('newChatModal');
}

function showProfile() {
    document.getElementById('profileAvatar').style.background = state.user.avatar_color;
    document.getElementById('profileAvatar').textContent = state.user.username[0];
    document.getElementById('profileUsername').textContent = state.user.username;
    document.getElementById('profileBio').value = state.user.bio || '';
    
    renderColorPicker();
    openModal('profileModal');
}

function showSettings() {
    showProfile();
}

function showChatInfo() {
    if (!state.currentChat) return;
    
    document.getElementById('chatInfoTitle').textContent = state.currentChat.name;
    
    const content = document.getElementById('chatInfoContent');
    const members = state.currentChat.members.map(m => `
        <div class="chat-info-member">
            <div class="avatar avatar-xs" style="background:${m.avatar_color}">${m.username[0]}</div>
            <div>
                <div class="member-name">${escapeHtml(m.username)}${m.id === state.user.id ? ' (вы)' : ''}</div>
                <div class="member-status ${m.is_online ? '' : 'offline'}">${m.is_online ? 'в сети' : 'не в сети'}</div>
            </div>
        </div>
    `).join('');

    content.innerHTML = `
        <div class="chat-info-members">
            <div class="form-label">Участники (${state.currentChat.members.length})</div>
            ${members}
        </div>
    `;
    
    openModal('chatInfoModal');
}

function openModal(id) {
    document.getElementById(id).classList.add('show');
}

function closeModal(id) {
    document.getElementById(id).classList.remove('show');
}

// ── Вкладки модалки "Новый чат" ──────────────────────────
function switchModalTab(tab) {
    document.querySelectorAll('.modal-tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.modal-panel').forEach(p => p.classList.remove('active'));
    
    if (tab === 'private') {
        document.querySelectorAll('.modal-tab')[0].classList.add('active');
        document.getElementById('privatePanel').classList.add('active');
    } else {
        document.querySelectorAll('.modal-tab')[1].classList.add('active');
        document.getElementById('groupPanel').classList.add('active');
    }
}

// ── Списки пользователей ─────────────────────────────────
function renderUserLists() {
    // Для личных чатов
    const userList = document.getElementById('userList');
    userList.innerHTML = state.users.map(u => `
        <div class="user-item" onclick="startPrivateChat(${u.id})">
            <div class="avatar avatar-sm" style="background:${u.avatar_color}">
                ${u.username[0]}
                ${u.is_online ? '<div class="online-dot online-dot-sm"></div>' : ''}
            </div>
            <div class="user-item-info">
                <div class="user-item-name">${escapeHtml(u.username)}</div>
                <div class="user-item-bio">${escapeHtml(u.bio || '')}</div>
            </div>
        </div>
    `).join('');

    // Для групп
    const groupList = document.getElementById('groupUserList');
    groupList.innerHTML = state.users.map(u => `
        <div class="user-item ${state.selectedGroupMembers.has(u.id) ? 'selected' : ''}" 
             onclick="toggleGroupMember(${u.id}, this)">
            <div class="avatar avatar-sm" style="background:${u.avatar_color}">
                ${u.username[0]}
            </div>
            <div class="user-item-info">
                <div class="user-item-name">${escapeHtml(u.username)}</div>
            </div>
            <div class="check-mark"></div>
        </div>
    `).join('');
}

async function startPrivateChat(userId) {
    try {
        const res = await fetch(`/api/chats/private/${userId}`, { method: 'POST' });
        const data = await res.json();
        closeModal('newChatModal');
        await loadChats();
        openChat(data.chat.id);
    } catch (e) {
        console.error('Ошибка создания чата:', e);
    }
}

function toggleGroupMember(userId, el) {
    if (state.selectedGroupMembers.has(userId)) {
        state.selectedGroupMembers.delete(userId);
        el.classList.remove('selected');
    } else {
        state.selectedGroupMembers.add(userId);
        el.classList.add('selected');
    }
}

async function createGroup() {
    const name = document.getElementById('groupName').value.trim();
    if (!name) {
        alert('Введите название группы');
        return;
    }

    try {
        const res = await fetch('/api/chats/group', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: name,
                members: Array.from(state.selectedGroupMembers)
            })
        });
        const data = await res.json();
        if (data.error) {
            alert(data.error);
            return;
        }
        closeModal('newChatModal');
        await loadChats();
        openChat(data.chat.id);
    } catch (e) {
        console.error('Ошибка создания группы:', e);
    }
}

// ── Цветовой пикер ───────────────────────────────────────
function renderColorPicker() {
    const colors = ['#6C5CE7', '#00B894', '#E17055', '#0984E3', '#FDCB6E', '#E84393', '#00CEC9', '#A29BFE', '#FF6B6B', '#54A0FF'];
    const picker = document.getElementById('colorPicker');
    
    picker.innerHTML = colors.map(c => `
        <div class="color-swatch ${c === state.user.avatar_color ? 'active' : ''}" 
             style="background:${c}" 
             onclick="selectColor('${c}', this)"></div>
    `).join('');
}

let selectedColor = null;

function selectColor(color, el) {
    selectedColor = color;
    document.querySelectorAll('.color-swatch').forEach(s => s.classList.remove('active'));
    el.classList.add('active');
}

async function saveProfile() {
    const bio = document.getElementById('profileBio').value.trim();
    const updates = { bio };
    if (selectedColor) updates.avatar_color = selectedColor;

    try {
        const res = await fetch('/api/users/me', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(updates)
        });
        const data = await res.json();
        if (data.success) {
            state.user = data.user;
            updateMyProfile();
            closeModal('profileModal');
        }
    } catch (e) {
        console.error('Ошибка сохранения:', e);
    }
}

async function handleLogout() {
    if (!confirm('Выйти из аккаунта?')) return;
    try {
        await fetch('/api/logout');
        window.location.href = '/';
    } catch (e) {
        console.error('Ошибка выхода:', e);
    }
}

// ── Утилиты ──────────────────────────────────────────────
function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

function truncate(str, len) {
    if (!str) return '';
    return str.length > len ? str.substring(0, len) + '…' : str;
}
