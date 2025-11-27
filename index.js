import {
    makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';
import express from 'express';
import QRCode from 'qrcode';
import fs from 'fs';
import pino from 'pino';

// --- CONFIGURACIÓN ---
const PORT = process.env.PORT || 3000;
const DB_FILE = './database.json';
const AUTH_DIR = './auth_info_baileys';

// Variables globales para el estado
let sock;
let qrCodeDataURL = null;
let isConnected = false;

// --- SERVIDOR EXPRESS (PARA EL QR) ---
const app = express();

app.get('/', (req, res) => {
    if (isConnected) {
        return res.send('<h1 style="color:green; font-family: sans-serif;">✅ Bot Conectado y Listo</h1>');
    }
    if (qrCodeDataURL) {
        return res.send(`
            <div style="text-align:center; font-family: sans-serif;">
                <h1>Escanea este QR con WhatsApp</h1>
                <img src="${qrCodeDataURL}" alt="QR Code" style="border: 5px solid #333; border-radius: 10px;" />
                <p>Recarga la página si el QR expira.</p>
            </div>
        `);
    }
    return res.send('<h1 style="font-family: sans-serif;">⏳ Iniciando... recarga en unos segundos.</h1>');
});

app.listen(PORT, () => {
    console.log(`Servidor web iniciado en el puerto ${PORT}`);
});

// --- BASE DE DATOS (JSON) ---
function loadDatabase() {
    if (!fs.existsSync(DB_FILE)) {
        fs.writeFileSync(DB_FILE, JSON.stringify([]));
        return [];
    }
    try {
        return JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    } catch (e) {
        return [];
    }
}

function saveDatabase(data) {
    fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

// --- PARSEO DE FECHAS (dd/mm/yyyy hh:mm(am|pm)) ---
function parseCustomDate(dateStr, timeStr) {
    // dateStr: 27/11/2025
    // timeStr: 01:30pm
    try {
        const [day, month, year] = dateStr.split('/').map(Number);
        
        const ampm = timeStr.slice(-2).toLowerCase(); // am o pm
        let [hours, minutes] = timeStr.slice(0, -2).split(':').map(Number);

        if (ampm === 'pm' && hours !== 12) hours += 12;
        if (ampm === 'am' && hours === 12) hours = 0;

        const dateObj = new Date(year, month - 1, day, hours, minutes, 0);
        return dateObj.getTime(); // Retorna timestamp
    } catch (e) {
        return null;
    }
}

// --- LÓGICA DEL BOT ---
async function startBot() {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }), // Logs limpios
        printQRInTerminal: false, // IMPORTANTE: No imprimir en consola
        auth: state,
        browser: ["SchoolBot", "Chrome", "1.0"]
    });

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            // Convertimos el string del QR a una imagen Data URI para mostrar en la web
            qrCodeDataURL = await QRCode.toDataURL(qr);
            isConnected = false;
            console.log('NUEVO QR GENERADO (Ver en navegador)');
        }

        if (connection === 'open') {
            isConnected = true;
            qrCodeDataURL = null; // Limpiar QR
            console.log('✅ Bot conectado a WhatsApp correctamente');
        }

        if (connection === 'close') {
            isConnected = false;
            const shouldReconnect = (lastDisconnect.error)?.output?.statusCode !== DisconnectReason.loggedOut;
            console.log('Conexión cerrada. Reconectando...', shouldReconnect);
            if (shouldReconnect) {
                startBot();
            }
        }
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('messages.upsert', async ({ messages }) => {
        const msg = messages[0];
        if (!msg.message || msg.key.fromMe) return;

        const type = Object.keys(msg.message)[0];
        const body = type === 'conversation' 
            ? msg.message.conversation 
            : type === 'extendedTextMessage' 
                ? msg.message.extendedTextMessage.text 
                : '';
        
        const sender = msg.key.remoteJid;

        if (!body.startsWith('!')) return;

        console.log(`Comando recibido: ${body} de ${sender}`);

        // --- COMANDOS ---
        
        // !info
        if (body === '!info') {
            const infoText = `🤖 *Proyecto Escolar Bot*\n\n📚 *Materia:* Desarrollo\n👨‍🏫 *Profesor:* Miguel Velez\n👥 *Integrantes:*\n- Miguel Zaña\n- Jesus Albuquerque`;
            await sock.sendMessage(sender, { text: infoText });
        }

        // !recordar <descripción> <fecha> <hora>
        else if (body.startsWith('!recordar ')) {
            // Regex para capturar: descripción (todo hasta la fecha) fecha hora
            // Ejemplo: !recordar Comprar cartulina 28/11/2025 03:00pm
            const args = body.match(/!recordar (.+) (\d{2}\/\d{2}\/\d{4}) (\d{1,2}:\d{2}(?:am|pm))/);

            if (!args) {
                await sock.sendMessage(sender, { text: '❌ Formato incorrecto.\nUso: !recordar <descripción> <dd/mm/yyyy> <hh:mm(am|pm)>\nEj: !recordar Examen Math 28/11/2025 02:30pm' });
                return;
            }

            const [_, desc, dateStr, timeStr] = args;
            const timestamp = parseCustomDate(dateStr, timeStr);

            if (!timestamp || isNaN(timestamp)) {
                await sock.sendMessage(sender, { text: '❌ Fecha u hora inválida.' });
                return;
            }

            if (timestamp < Date.now()) {
                await sock.sendMessage(sender, { text: '❌ No puedes programar recordatorios en el pasado.' });
                return;
            }

            const db = loadDatabase();
            db.push({
                desc,
                dateStr,
                timeStr,
                timestamp,
                sender,
                createdAt: Date.now()
            });
            saveDatabase(db);

            await sock.sendMessage(sender, { text: `✅ Recordatorio guardado:\n"${desc}"\n📅 ${dateStr} ⏰ ${timeStr}` });
        }

        // !ver recordatorios
        else if (body === '!ver recordatorios') {
            const db = loadDatabase();
            // Filtramos solo los del usuario (opcional, aquí muestro todos por simplicidad escolar)
            const myReminders = db.filter(r => r.sender === sender);

            if (myReminders.length === 0) {
                await sock.sendMessage(sender, { text: '📭 No tienes recordatorios pendientes.' });
                return;
            }

            let text = '📋 *Tus Recordatorios:*\n';
            myReminders.forEach((r, i) => {
                text += `\n${i + 1}. *${r.desc}*\n   📅 ${r.dateStr} ${r.timeStr}`;
            });
            text += '\n\nUsa !eliminar <número> para borrar uno.';
            await sock.sendMessage(sender, { text });
        }

        // !eliminar <número>
        else if (body.startsWith('!eliminar ')) {
            const index = parseInt(body.split(' ')[1]) - 1;
            const db = loadDatabase();
            const myReminders = db.filter(r => r.sender === sender);

            if (isNaN(index) || index < 0 || index >= myReminders.length) {
                await sock.sendMessage(sender, { text: '❌ Número inválido. Usa "!ver recordatorios" para ver los índices.' });
                return;
            }

            // Encontrar el objeto exacto en la DB global para borrarlo
            const itemToDelete = myReminders[index];
            const newDb = db.filter(r => r !== itemToDelete); // Filtramos excluyendo ese objeto
            saveDatabase(newDb);

            await sock.sendMessage(sender, { text: '🗑️ Recordatorio eliminado.' });
        }
    });
}

// --- INTERVALO DE CHECKEO (CADA 60s) ---
setInterval(async () => {
    if (!isConnected || !sock) return;

    const db = loadDatabase();
    const now = Date.now();
    const remaining = [];
    let changed = false;

    for (const reminder of db) {
        // Si el tiempo ya pasó (margen de 60s para asegurar que se envíe)
        if (now >= reminder.timestamp) {
            try {
                await sock.sendMessage(reminder.sender, { 
                    text: `⏰ *RECORDATORIO* ⏰\n\n📌 ${reminder.desc}\n📅 Fecha programada: ${reminder.dateStr} ${reminder.timeStr}` 
                });
                console.log(`Recordatorio enviado a ${reminder.sender}`);
                changed = true;
            } catch (error) {
                console.error("Error enviando recordatorio:", error);
                // Si falla, lo mantenemos en la lista para intentar luego (o se podría borrar)
                remaining.push(reminder); 
            }
        } else {
            remaining.push(reminder);
        }
    }

    if (changed) {
        saveDatabase(remaining);
    }

}, 60 * 1000); // 60 segundos

// Iniciar
startBot();