const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const path = require('path');
const { v4: uuidv4 } = require('uuid');

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  },
  pingTimeout: 60000,
  pingInterval: 25000
});

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const ADMIN_CODE = 'admin123';
const MAX_MESSAGES = 10;

// Rooms storage: { roomId: { adminSocketId, videoUrl, state, messages, chatEnabled, users } }
const rooms = {};

// Helper: get room or return null
function getRoom(roomId) {
  return rooms[roomId] || null;
}

// Helper: broadcast room state to all in room
function broadcastRoomState(roomId) {
  const room = getRoom(roomId);
  if (!room) return;
  io.to(roomId).emit('room_state', {
    videoUrl: room.videoUrl,
    state: room.state,
    chatEnabled: room.chatEnabled,
    userCount: room.users.size
  });
}

// Helper: broadcast messages
function broadcastMessages(roomId) {
  const room = getRoom(roomId);
  if (!room) return;
  io.to(roomId).emit('chat_messages', room.messages);
}

// REST: Create room (admin only)
app.post('/api/create-room', (req, res) => {
  const { adminCode } = req.body;
  if (adminCode !== ADMIN_CODE) {
    return res.status(403).json({ error: 'Yanlış admin kodu' });
  }
  const roomId = uuidv4().substring(0, 8).toUpperCase();
  rooms[roomId] = {
    adminSocketId: null,
    videoUrl: '',
    state: {
      playing: false,
      currentTime: 0,
      updatedAt: Date.now()
    },
    messages: [],
    chatEnabled: true,
    users: new Set()
  };
  res.json({ roomId });
});

// REST: Check room exists
app.get('/api/room/:roomId', (req, res) => {
  const room = getRoom(req.params.roomId.toUpperCase());
  if (!room) {
    return res.status(404).json({ error: 'Otaq tapılmadı' });
  }
  res.json({
    exists: true,
    videoUrl: room.videoUrl,
    chatEnabled: room.chatEnabled,
    userCount: room.users.size
  });
});

// Serve frontend
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Socket.IO
io.on('connection', (socket) => {
  console.log(`[Socket] Connected: ${socket.id}`);

  // Join room
  socket.on('join_room', ({ roomId, isAdmin, adminCode }) => {
    const rid = roomId.toUpperCase();
    const room = getRoom(rid);
    if (!room) {
      socket.emit('error', { message: 'Otaq tapılmadı' });
      return;
    }

    if (isAdmin) {
      if (adminCode !== ADMIN_CODE) {
        socket.emit('error', { message: 'Yanlış admin kodu' });
        return;
      }
      room.adminSocketId = socket.id;
      socket.isAdmin = true;
    }

    socket.roomId = rid;
    socket.join(rid);
    room.users.add(socket.id);

    socket.emit('joined', {
      roomId: rid,
      isAdmin: !!socket.isAdmin,
      videoUrl: room.videoUrl,
      state: room.state,
      chatEnabled: room.chatEnabled,
      messages: room.messages
    });

    // Notify others
    io.to(rid).emit('user_count', { count: room.users.size });

    console.log(`[Room ${rid}] ${socket.isAdmin ? 'Admin' : 'Viewer'} joined. Total: ${room.users.size}`);
  });

  // Admin: set video URL
  socket.on('set_video', ({ videoUrl }) => {
    const room = getRoom(socket.roomId);
    if (!room || room.adminSocketId !== socket.id) return;

    room.videoUrl = videoUrl;
    room.state = { playing: false, currentTime: 0, updatedAt: Date.now() };

    io.to(socket.roomId).emit('video_changed', {
      videoUrl,
      state: room.state
    });
    console.log(`[Room ${socket.roomId}] Video set: ${videoUrl}`);
  });

  // Admin: sync video state (play/pause/seek)
  socket.on('sync_state', ({ playing, currentTime }) => {
    const room = getRoom(socket.roomId);
    if (!room || room.adminSocketId !== socket.id) return;

    room.state = {
      playing,
      currentTime,
      updatedAt: Date.now()
    };

    // Broadcast to everyone EXCEPT admin (admin already has it)
    socket.to(socket.roomId).emit('sync_state', {
      playing,
      currentTime,
      serverTime: Date.now()
    });
  });

  // Admin: heartbeat to keep state fresh
  socket.on('time_update', ({ currentTime }) => {
    const room = getRoom(socket.roomId);
    if (!room || room.adminSocketId !== socket.id) return;
    room.state.currentTime = currentTime;
    room.state.updatedAt = Date.now();
  });

  // Admin: toggle chat
  socket.on('toggle_chat', ({ enabled }) => {
    const room = getRoom(socket.roomId);
    if (!room || room.adminSocketId !== socket.id) return;

    room.chatEnabled = enabled;
    io.to(socket.roomId).emit('chat_toggled', { enabled });
  });

  // Admin: clear all messages
  socket.on('clear_chat', () => {
    const room = getRoom(socket.roomId);
    if (!room || room.adminSocketId !== socket.id) return;
    room.messages = [];
    io.to(socket.roomId).emit('chat_messages', []);
  });

  // Send chat message
  socket.on('send_message', ({ username, text }) => {
    const room = getRoom(socket.roomId);
    if (!room) return;
    if (!room.chatEnabled) {
      socket.emit('error', { message: 'Şərh yazma bağlıdır' });
      return;
    }
    if (!text || !text.trim()) return;
    if (text.length > 300) {
      socket.emit('error', { message: 'Mesaj çox uzundur (max 300 simvol)' });
      return;
    }

    const message = {
      id: uuidv4(),
      username: (username || 'İstifadəçi').substring(0, 30),
      text: text.trim().substring(0, 300),
      timestamp: Date.now(),
      isAdmin: room.adminSocketId === socket.id
    };

    room.messages.push(message);

    // Keep only last MAX_MESSAGES
    if (room.messages.length > MAX_MESSAGES) {
      room.messages = room.messages.slice(-MAX_MESSAGES);
    }

    io.to(socket.roomId).emit('chat_messages', room.messages);
  });

  // Request current state (for late joiners)
  socket.on('request_sync', () => {
    const room = getRoom(socket.roomId);
    if (!room) return;

    // Calculate adjusted time
    const elapsed = (Date.now() - room.state.updatedAt) / 1000;
    const adjustedTime = room.state.playing
      ? room.state.currentTime + elapsed
      : room.state.currentTime;

    socket.emit('sync_state', {
      playing: room.state.playing,
      currentTime: adjustedTime,
      serverTime: Date.now()
    });
  });

  // Disconnect
  socket.on('disconnect', () => {
    const room = getRoom(socket.roomId);
    if (room) {
      room.users.delete(socket.id);
      if (room.adminSocketId === socket.id) {
        room.adminSocketId = null;
        io.to(socket.roomId).emit('admin_left');
      }
      io.to(socket.roomId).emit('user_count', { count: room.users.size });
      console.log(`[Room ${socket.roomId}] User left. Total: ${room.users.size}`);
    }
    console.log(`[Socket] Disconnected: ${socket.id}`);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`SyncWatch server running on port ${PORT}`);
});
