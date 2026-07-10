"""
Messenger — веб-мессенджер на Flask + Socket.IO
Запуск: python app.py
"""

import os
import json
from datetime import datetime, timezone, timedelta
from flask import Flask, render_template, request, redirect, url_for, jsonify, session
from flask_socketio import SocketIO, emit, join_room, leave_room
from flask_sqlalchemy import SQLAlchemy
from flask_login import LoginManager, UserMixin, login_user, logout_user, login_required, current_user
from werkzeug.security import generate_password_hash, check_password_hash

# ── Настройка ──────────────────────────────────────────────────────────

app = Flask(__name__)
app.config['SECRET_KEY'] = 'messenger-secret-key-change-me'
app.config['SQLALCHEMY_DATABASE_URI'] = 'sqlite:///messenger.db'
app.config['SQLALCHEMY_TRACK_MODIFICATIONS'] = False

db = SQLAlchemy(app)
socketio = SocketIO(app, cors_allowed_origins="*", async_mode='eventlet')
login_manager = LoginManager(app)
login_manager.login_view = 'index'

# Хранилище онлайн-пользователей {user_id: sid}
online_users = {}
# Хранилище сидов → user_id
sid_to_user = {}

# ── Модели базы данных ────────────────────────────────────────────────

class User(UserMixin, db.Model):
    id = db.Column(db.Integer, primary_key=True)
    username = db.Column(db.String(80), unique=True, nullable=False)
    email = db.Column(db.String(120), unique=True, nullable=False)
    password_hash = db.Column(db.String(256), nullable=False)
    avatar_color = db.Column(db.String(7), default='#6C5CE7')
    bio = db.Column(db.String(200), default='')
    last_seen = db.Column(db.DateTime, default=datetime.utcnow)
    created_at = db.Column(db.DateTime, default=datetime.utcnow)

    def set_password(self, password):
        self.password_hash = generate_password_hash(password)

    def check_password(self, password):
        return check_password_hash(self.password_hash, password)

    def to_dict(self):
        return {
            'id': self.id,
            'username': self.username,
            'email': self.email,
            'avatar_color': self.avatar_color,
            'bio': self.bio,
            'last_seen': self.last_seen.isoformat() if self.last_seen else None,
            'is_online': self.id in online_users
        }


# Таблица участников чата (для групповых)
chat_members = db.Table('chat_members',
    db.Column('user_id', db.Integer, db.ForeignKey('user.id')),
    db.Column('chat_id', db.Integer, db.ForeignKey('chat.id'))
)


class Chat(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    name = db.Column(db.String(100), nullable=True)  # None для личных чатов
    is_group = db.Column(db.Boolean, default=False)
    avatar_color = db.Column(db.String(7), default='#00B894')
    created_at = db.Column(db.DateTime, default=datetime.utcnow)
    members = db.relationship('User', secondary=chat_members, backref='chats')

    def to_dict(self, current_user_id):
        other_members = [m for m in self.members if m.id != current_user_id]
        if self.is_group:
            display_name = self.name or 'Группа'
        else:
            display_name = other_members[0].username if other_members else 'Чат'
        
        last_msg = Message.query.filter_by(chat_id=self.id).order_by(Message.created_at.desc()).first()
        
        return {
            'id': self.id,
            'name': display_name,
            'is_group': self.is_group,
            'avatar_color': self.avatar_color,
            'members': [m.to_dict() for m in self.members],
            'last_message': last_msg.to_dict() if last_msg else None,
            'unread': 0
        }


class Message(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    content = db.Column(db.Text, nullable=False)
    user_id = db.Column(db.Integer, db.ForeignKey('user.id'), nullable=False)
    chat_id = db.Column(db.Integer, db.ForeignKey('chat.id'), nullable=False)
    created_at = db.Column(db.DateTime, default=datetime.utcnow)
    is_edited = db.Column(db.Boolean, default=False)
    is_deleted = db.Column(db.Boolean, default=False)

    user = db.relationship('User', backref='messages')
    chat = db.relationship('Chat', backref='messages')

    def to_dict(self):
        return {
            'id': self.id,
            'content': '🗑 Сообщение удалено' if self.is_deleted else self.content,
            'user_id': self.user_id,
            'username': self.user.username,
            'avatar_color': self.user.avatar_color,
            'chat_id': self.chat_id,
            'created_at': self.created_at.strftime('%H:%M'),
            'created_at_full': self.created_at.isoformat(),
            'is_edited': self.is_edited,
            'is_deleted': self.is_deleted,
            'is_online': self.user_id in online_users
        }


# ── Загрузчик пользователя ────────────────────────────────────────────

@login_manager.user_loader
def load_user(user_id):
    return User.query.get(int(user_id))


# ── Маршруты (страницы) ───────────────────────────────────────────────

@app.route('/')
def index():
    if current_user.is_authenticated:
        return redirect(url_for('chat_page'))
    return render_template('index.html')


@app.route('/chat')
@login_required
def chat_page():
    return render_template('chat.html', user=current_user.to_dict())


# ── API ────────────────────────────────────────────────────────────────

@app.route('/api/register', methods=['POST'])
def register():
    data = request.json
    username = data.get('username', '').strip()
    email = data.get('email', '').strip()
    password = data.get('password', '')

    if not username or not email or not password:
        return jsonify({'error': 'Заполните все поля'}), 400

    if len(username) < 2:
        return jsonify({'error': 'Имя минимум 2 символа'}), 400

    if len(password) < 4:
        return jsonify({'error': 'Пароль минимум 4 символа'}), 400

    if User.query.filter_by(username=username).first():
        return jsonify({'error': 'Такой логин уже занят'}), 400

    if User.query.filter_by(email=email).first():
        return jsonify({'error': 'Такой email уже используется'}), 400

    import random
    colors = ['#6C5CE7', '#00B894', '#E17055', '#0984E3', '#FDCB6E', '#E84393', '#00CEC9', '#A29BFE']
    user = User(
        username=username,
        email=email,
        avatar_color=random.choice(colors)
    )
    user.set_password(password)
    db.session.add(user)
    db.session.commit()

    login_user(user)
    return jsonify({'success': True, 'user': user.to_dict()})


@app.route('/api/login', methods=['POST'])
def login():
    data = request.json
    username = data.get('username', '').strip()
    password = data.get('password', '')

    user = User.query.filter_by(username=username).first()
    if not user or not user.check_password(password):
        return jsonify({'error': 'Неверный логин или пароль'}), 400

    login_user(user)
    return jsonify({'success': True, 'user': user.to_dict()})


@app.route('/api/logout')
@login_required
def logout():
    logout_user()
    return jsonify({'success': True})


@app.route('/api/chats')
@login_required
def get_chats():
    chats = current_user.chats
    chat_list = sorted(
        [c.to_dict(current_user.id) for c in chats],
        key=lambda x: x['last_message']['created_at_full'] if x['last_message'] else '',
        reverse=True
    )
    return jsonify({'chats': chat_list})


@app.route('/api/chats/private/<int:user_id>', methods=['POST'])
@login_required
def create_private_chat(user_id):
    other = User.query.get_or_404(user_id)
    
    # Ищем существующий личный чат
    for chat in current_user.chats:
        if not chat.is_group and other in chat.members:
            return jsonify({'chat': chat.to_dict(current_user.id)})
    
    # Создаём новый
    chat = Chat(is_group=False)
    chat.members.append(current_user)
    chat.members.append(other)
    db.session.add(chat)
    db.session.commit()
    return jsonify({'chat': chat.to_dict(current_user.id)})


@app.route('/api/chats/group', methods=['POST'])
@login_required
def create_group_chat():
    data = request.json
    name = data.get('name', '').strip()
    member_ids = data.get('members', [])

    if not name:
        return jsonify({'error': 'Введите название группы'}), 400

    import random
    colors = ['#00B894', '#E17055', '#0984E3', '#FDCB6E', '#E84393', '#6C5CE7']
    
    chat = Chat(name=name, is_group=True, avatar_color=random.choice(colors))
    chat.members.append(current_user)
    
    for mid in member_ids:
        user = User.query.get(mid)
        if user and user != current_user:
            chat.members.append(user)
    
    db.session.add(chat)
    db.session.commit()
    return jsonify({'chat': chat.to_dict(current_user.id)})


@app.route('/api/chats/<int:chat_id>/messages')
@login_required
def get_messages(chat_id):
    chat = Chat.query.get_or_404(chat_id)
    if current_user not in chat.members:
        return jsonify({'error': 'Нет доступа'}), 403
    
    page = request.args.get('page', 1, type=int)
    per_page = 50
    messages = Message.query.filter_by(chat_id=chat_id, is_deleted=False)\
        .order_by(Message.created_at.desc())\
        .paginate(page=page, per_page=per_page, error_out=False)
    
    return jsonify({
        'messages': [m.to_dict() for m in reversed(messages.items)],
        'has_more': messages.has_next
    })


@app.route('/api/chats/<int:chat_id>/rename', methods=['POST'])
@login_required
def rename_chat(chat_id):
    chat = Chat.query.get_or_404(chat_id)
    if current_user not in chat.members:
        return jsonify({'error': 'Нет доступа'}), 403
    
    name = request.json.get('name', '').strip()
    if not name:
        return jsonify({'error': 'Введите название'}), 400
    
    chat.name = name
    db.session.commit()
    return jsonify({'success': True, 'name': name})


@app.route('/api/users')
@login_required
def get_users():
    users = User.query.filter(User.id != current_user.id).all()
    return jsonify({'users': [u.to_dict() for u in users]})


@app.route('/api/users/me', methods=['GET', 'PUT'])
@login_required
def user_profile():
    if request.method == 'PUT':
        data = request.json
        if 'bio' in data:
            current_user.bio = data['bio'][:200]
        if 'avatar_color' in data:
            current_user.avatar_color = data['avatar_color']
        db.session.commit()
        return jsonify({'success': True, 'user': current_user.to_dict()})
    return jsonify({'user': current_user.to_dict()})


@app.route('/api/messages/<int:msg_id>', methods=['DELETE'])
@login_required
def delete_message(msg_id):
    msg = Message.query.get_or_404(msg_id)
    if msg.user_id != current_user.id:
        return jsonify({'error': 'Можно удалять только свои сообщения'}), 403
    msg.is_deleted = True
    db.session.commit()
    socketio.emit('message_deleted', {'message_id': msg_id, 'chat_id': msg.chat_id}, room=f'chat_{msg.chat_id}')
    return jsonify({'success': True})


@app.route('/api/messages/<int:msg_id>', methods=['PUT'])
@login_required
def edit_message(msg_id):
    msg = Message.query.get_or_404(msg_id)
    if msg.user_id != current_user.id:
        return jsonify({'error': 'Можно редактировать только свои'}), 403
    
    content = request.json.get('content', '').strip()
    if not content:
        return jsonify({'error': 'Сообщение не может быть пустым'}), 400
    
    msg.content = content
    msg.is_edited = True
    db.session.commit()
    
    data = msg.to_dict()
    socketio.emit('message_edited', data, room=f'chat_{msg.chat_id}')
    return jsonify({'success': True, 'message': data})


# ── Socket.IO события ─────────────────────────────────────────────────

@socketio.on('connect')
def handle_connect():
    if current_user.is_authenticated:
        online_users[current_user.id] = request.sid
        sid_to_user[request.sid] = current_user.id
        current_user.last_seen = datetime.utcnow()
        db.session.commit()
        
        # Присоединяемся ко всем чатам пользователя
        for chat in current_user.chats:
            join_room(f'chat_{chat.id}')
        
        emit('user_online', {'user_id': current_user.id}, broadcast=True)


@socketio.on('disconnect')
def handle_disconnect():
    uid = sid_to_user.pop(request.sid, None)
    if uid:
        online_users.pop(uid, None)
        user = User.query.get(uid)
        if user:
            user.last_seen = datetime.utcnow()
            db.session.commit()
        emit('user_offline', {'user_id': uid}, broadcast=True)


@socketio.on('send_message')
def handle_send_message(data):
    if not current_user.is_authenticated:
        return
    
    chat_id = data.get('chat_id')
    content = data.get('content', '').strip()
    
    if not content or not chat_id:
        return
    
    chat = Chat.query.get(chat_id)
    if not chat or current_user not in chat.members:
        return
    
    msg = Message(content=content, user_id=current_user.id, chat_id=chat_id)
    db.session.add(msg)
    db.session.commit()
    
    emit('new_message', msg.to_dict(), room=f'chat_{chat_id}')


@socketio.on('typing')
def handle_typing(data):
    if not current_user.is_authenticated:
        return
    chat_id = data.get('chat_id')
    is_typing = data.get('is_typing', False)
    emit('user_typing', {
        'user_id': current_user.id,
        'username': current_user.username,
        'chat_id': chat_id,
        'is_typing': is_typing
    }, room=f'chat_{chat_id}', include_self=False)


@socketio.on('join_chat')
def handle_join_chat(data):
    chat_id = data.get('chat_id')
    if chat_id:
        join_room(f'chat_{chat_id}')


@socketio.on('leave_chat')
def handle_leave_chat(data):
    chat_id = data.get('chat_id')
    if chat_id:
        leave_room(f'chat_{chat_id}')


# ── Запуск ─────────────────────────────────────────────────────────────

def init_db():
    """Создание таблиц и тестовых данных"""
    with app.app_context():
        db.create_all()
        
        # Создаём тестовых пользователей, если база пуста
        if User.query.count() == 0:
            users_data = [
                ('alice', 'alice@test.com', '#6C5CE7', 'Привет! Я Алиса 🌸'),
                ('bob', 'bob@test.com', '#00B894', 'Bob here 🚀'),
                ('charlie', 'charlie@test.com', '#E17055', 'Charlie — музыкант 🎸'),
                ('diana', 'diana@test.com', '#0984E3', 'Дизайнер из Питера ✨'),
            ]
            demo_users = []
            for uname, email, color, bio in users_data:
                u = User(username=uname, email=email, avatar_color=color, bio=bio)
                u.set_password('1234')
                db.session.add(u)
                demo_users.append(u)
            
            db.session.commit()
            
            # Создаём демо-чаты
            # Личный чат
            chat1 = Chat(is_group=False)
            chat1.members.extend([demo_users[0], demo_users[1]])
            db.session.add(chat1)
            
            # Групповой чат
            chat2 = Chat(name='Друзья 🎉', is_group=True, avatar_color='#FDCB6E')
            chat2.members.extend(demo_users)
            db.session.add(chat2)
            
            db.session.commit()
            
            # Демо-сообщения
            demo_messages = [
                (chat1.id, demo_users[0].id, 'Привет Боб! Как дела?'),
                (chat1.id, demo_users[1].id, 'Привет! Всё отлично, работаю над проектом 🛠'),
                (chat1.id, demo_users[0].id, 'Круто! Покажешь потом?'),
                (chat1.id, demo_users[1].id, 'Конечно! 🙌'),
                (chat2.id, demo_users[2].id, 'Всем привет! Кто сегодня идёт на концерт? 🎵'),
                (chat2.id, demo_users[3].id, 'Я хочу! Где и во сколько?'),
                (chat2.id, demo_users[0].id, 'Я тоже в деле! 🙋‍♀️'),
                (chat2.id, demo_users[1].id, 'Давайте встретимся в 19:00 у метро'),
                (chat2.id, demo_users[2].id, 'Супер, договорились! 🎸'),
            ]
            for cid, uid, text in demo_messages:
                db.session.add(Message(content=text, user_id=uid, chat_id=cid))
            
            db.session.commit()
            print("✅ Демо-данные созданы! Тестовые пользователи: alice, bob, charlie, diana (пароль: 1234)")


if __name__ == '__main__':
    init_db()
    print("\n🚀 Мессенджер запущен!")
    print("   Откройте: http://localhost:5000\n")
    socketio.run(app, host='0.0.0.0', port=5600, debug=True)
