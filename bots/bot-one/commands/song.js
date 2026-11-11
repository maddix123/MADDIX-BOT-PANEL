const axios = require('axios');
const yts = require('yt-search');
const fs = require('fs');
const path = require('path');
const { toAudio } = require('../lib/converter');
const ytdlp = require('../lib/ytdlp');
const { getBranding } = require('../lib/liveBranding');

const AXIOS_DEFAULTS = {
	timeout: 60000,
	headers: {
		'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
		'Accept': 'application/json, text/plain, */*'
	}
};

async function tryRequest(getter, attempts = 3) {
	let lastError;
	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			return await getter();
		} catch (err) {
			lastError = err;
			if (attempt < attempts) {
				await new Promise(r => setTimeout(r, 1000 * attempt));
			}
		}
	}
	throw lastError;
}

// EliteProTech API - Primary
async function getEliteProTechDownloadByUrl(youtubeUrl) {
	const apiUrl = `https://eliteprotech-apis.zone.id/ytdown?url=${encodeURIComponent(youtubeUrl)}&format=mp3`;
	const res = await tryRequest(() => axios.get(apiUrl, AXIOS_DEFAULTS));
	if (res?.data?.success && res?.data?.downloadURL) {
		return {
			download: res.data.downloadURL,
			title: res.data.title
		};
	}
	throw new Error('EliteProTech ytdown returned no download');
}

async function getYupraDownloadByUrl(youtubeUrl) {
	const apiUrl = `https://api.yupra.my.id/api/downloader/ytmp3?url=${encodeURIComponent(youtubeUrl)}`;
	const res = await tryRequest(() => axios.get(apiUrl, AXIOS_DEFAULTS));
	if (res?.data?.success && res?.data?.data?.download_url) {
		return {
			download: res.data.data.download_url,
			title: res.data.data.title,
			thumbnail: res.data.data.thumbnail
		};
	}
	throw new Error('Yupra returned no download');
}

async function getOkatsuDownloadByUrl(youtubeUrl) {
	const apiUrl = `https://okatsu-rolezapiiz.vercel.app/downloader/ytmp3?url=${encodeURIComponent(youtubeUrl)}`;
	const res = await tryRequest(() => axios.get(apiUrl, AXIOS_DEFAULTS));
	// Okatsu response shape: { status, creator, title, format, thumb, duration, cached, dl }
	if (res?.data?.dl) {
		return {
			download: res.data.dl,
			title: res.data.title,
			thumbnail: res.data.thumb
		};
	}
	throw new Error('Okatsu ytmp3 returned no download');
}

/**
 * WhatsApp renames audio files to AUD-20251111-WA0001.mp3 when they arrive as
 * audio. Sending the same bytes as a document keeps the real filename, which is
 * what you asked for: "Shape of You.mp3", not "AUD-…".
 */
function safeSongName(title) {
    let n = String(title || 'song')
        .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/^[\s.\-]+|[\s.\-]+$/g, '')
        .trim();
    // keep letters, digits and ordinary punctuation from any script; drop emoji
    n = n.replace(/[^\p{L}\p{N}\p{M} .,&'()!\-]/gu, '').replace(/\s+/g, ' ').trim();
    if (n.length > 90) n = n.slice(0, 90).trim();
    return n || 'song';
}

async function songCommand(sock, chatId, message) {
    let needsCookies = false;
    let failReason = '';
    try {
        // The dispatcher passes the whole message, so ".song <arg>" arrives with
        // the command still attached. Strip it, otherwise the YouTube URL handed
        // to the downloader is literally ".song https://…" and fails.
        const raw = message.message?.conversation || message.message?.extendedTextMessage?.text || '';
        const text = raw.trim().replace(/^[^\s]+(\s+|$)/, '').trim();
        if (!text) {
            await sock.sendMessage(chatId, { text: 'Usage: .song <song name or YouTube link>' }, { quoted: message });
            return;
        }

        let video;
        const link = text.match(/https?:\/\/(?:www\.|m\.)?(?:youtube\.com|youtu\.be)\/[^\s]+/i);
        if (link) {
			video = { url: link[0] };
			// A bare link carries no title/thumbnail, which used to print
			// "Downloading: *undefined*". Fill both in cheaply.
			try {
				const id = (link[0].match(/(?:v=|youtu\.be\/|shorts\/|embed\/)([A-Za-z0-9_-]{11})/) || [])[1];
				if (id) {
					video.thumbnail = `https://i.ytimg.com/vi/${id}/sddefault.jpg`;
					const info = await yts({ videoId: id });
					if (info && info.title) {
						video.title = info.title;
						video.timestamp = info.timestamp || info.duration?.timestamp || '';
					}
				}
			} catch (_) { /* cosmetic only — never block the download */ }
        } else {
			const search = await yts(text);
			if (!search || !search.videos.length) {
                await sock.sendMessage(chatId, { text: 'No results found.' }, { quoted: message });
                return;
            }
			video = search.videos[0];
        }

        // Inform user
        await sock.sendMessage(chatId, {
            image: { url: video.thumbnail },
            caption: `🎵 Downloading: *${video.title || 'your song'}*` +
                (video.timestamp ? `\n⏱ Duration: ${video.timestamp}` : '')
        }, { quoted: message });

		// Try multiple APIs with fallback chain: EliteProTech -> Yupra -> Okatsu
		let audioData;
		let audioBuffer;
		let downloadSuccess = false;

		// ---- 1) Pick the source order ----
		// "Fast .song" (panel): SoundCloud/Audius first (2-4 s), YouTube only as backup.
		// Otherwise: YouTube first for the official track (10-15 s here), fallbacks as backup.
		const brand = getBranding();
		const fastMode = brand.preferFastSongs !== false;
		const youtubeOk = typeof ytdlp.youtubeUsable === 'function' ? ytdlp.youtubeUsable() : true;

		if (fastMode) {
			try {
				const fb = await ytdlp.fallbackAudio(video.title || text, { log: console.log });
				audioBuffer = fb.buffer;
				audioData = { title: fb.title };
				downloadSuccess = true;
				console.log(`[SONG] fast mode: ${fb.source} (${fb.size} bytes, ${fb.title})`);
			} catch (fbErr) {
				console.log('[SONG] fast sources failed, trying YouTube:', fbErr.message);
			}
		} else if (!youtubeOk) {
			console.log('[SONG] YouTube cookies unusable — using cookie-free sources directly');
		}

		if (!downloadSuccess && youtubeOk) {
			try {
				const local = await ytdlp.downloadAudio(video.url, { log: console.log });
				audioBuffer = local.buffer;
				audioData = { title: local.title || video.title };
				downloadSuccess = true;
				console.log(`[SONG] yt-dlp ok (${local.size} bytes, ${local.ext})`);
			} catch (localErr) {
				needsCookies = !!localErr.needsCookies;
				failReason = localErr.reason || '';
				console.log('[SONG] yt-dlp failed:', localErr.message);
			}
		}
		
		
		// ---- Fallbacks that never expire ----
		// YouTube is the only source that needs cookies. When it refuses (dead
		// cookies, blocked IP), SoundCloud and Audius have no session to expire, so
		// .song keeps working no matter what YouTube decides.
		let usedFallback = '';
		if (!downloadSuccess || !audioBuffer) {
			const q = video.title || video.artist || text;
			try {
				const fb = await ytdlp.fallbackAudio(q, { log: console.log });
				audioBuffer = fb.buffer;
				audioData = { title: fb.title };
				downloadSuccess = true;
				usedFallback = fb.source;
				console.log(`[SONG] served by fallback ${fb.source}: ${fb.title} (${fb.size} bytes)`);
			} catch (fbErr) {
				console.log('[SONG] all cookie-free fallbacks failed:', fbErr.message);
			}
		}

		// If every source failed, throw
		if (!downloadSuccess || !audioBuffer) {
			throw new Error('All download sources failed. The content may be unavailable or blocked in your region.');
		}

		// Only mention the fallback when we actually tried YouTube and it refused.
		// When YouTube is skipped on purpose (dead cookies) the customer sees nothing
		// unusual — the song simply arrives.
		if (usedFallback && youtubeOk) {
			try {
				await sock.sendMessage(chatId, {
					text: `ℹ️ YouTube is not serving this server right now, so this was downloaded from *${usedFallback}*.`
				}, { quoted: message });
			} catch (_) { /* cosmetic */ }
		}

		// Validate buffer
		if (!audioBuffer || audioBuffer.length === 0) {
			throw new Error('Downloaded audio buffer is empty');
		}

		// Detect actual file format from signature
		const firstBytes = audioBuffer.slice(0, 12);
		const hexSignature = firstBytes.toString('hex');
		const asciiSignature = firstBytes.toString('ascii', 4, 8);

		let actualMimetype = 'audio/mpeg';
		let fileExtension = 'mp3';
		let detectedFormat = 'unknown';

		// Check for MP4/M4A (ftyp box)
		if (asciiSignature === 'ftyp' || hexSignature.startsWith('000000')) {
			// Check if it's M4A (audio/mp4)
			const ftypBox = audioBuffer.slice(4, 8).toString('ascii');
			if (ftypBox === 'ftyp') {
				detectedFormat = 'M4A/MP4';
				actualMimetype = 'audio/mp4';
				fileExtension = 'm4a';
			}
		}
		// Check for MP3 (ID3 tag or MPEG frame sync)
		else if (audioBuffer.toString('ascii', 0, 3) === 'ID3' || 
		         (audioBuffer[0] === 0xFF && (audioBuffer[1] & 0xE0) === 0xE0)) {
			detectedFormat = 'MP3';
			actualMimetype = 'audio/mpeg';
			fileExtension = 'mp3';
		}
		// Check for OGG/Opus
		else if (audioBuffer.toString('ascii', 0, 4) === 'OggS') {
			detectedFormat = 'OGG/Opus';
			actualMimetype = 'audio/ogg; codecs=opus';
			fileExtension = 'ogg';
		}
		// Check for WAV
		else if (audioBuffer.toString('ascii', 0, 4) === 'RIFF') {
			detectedFormat = 'WAV';
			actualMimetype = 'audio/wav';
			fileExtension = 'wav';
		}
		else {
			// Default to M4A since that's what the signature often suggests
			actualMimetype = 'audio/mp4';
			fileExtension = 'm4a';
			detectedFormat = 'Unknown (defaulting to M4A)';
		}

		// Convert to MP3 if not already MP3
		let finalBuffer = audioBuffer;
		let finalMimetype = 'audio/mpeg';
		let finalExtension = 'mp3';

		if (fileExtension !== 'mp3') {
			try {
				finalBuffer = await toAudio(audioBuffer, fileExtension);
				if (!finalBuffer || finalBuffer.length === 0) {
					throw new Error('Conversion returned empty buffer');
				}
				finalMimetype = 'audio/mpeg';
				finalExtension = 'mp3';
			} catch (convErr) {
				throw new Error(`Failed to convert ${detectedFormat} to MP3: ${convErr.message}`);
			}
		}

		// ---- Deliver the file ----
		// Default: as a DOCUMENT so WhatsApp keeps the real name ("Shape of You.mp3")
		// instead of renaming it to AUD-20251111-WA0001.mp3. The panel can switch this
		// back to the inline player with "Send .song as a file (MP3)".
		const songTitle = audioData.title || video.title || 'song';
		const fileName = `${safeSongName(songTitle)}.${finalExtension}`;
		const asDocument = getBranding().songAsDocument !== false;

		if (asDocument) {
			await sock.sendMessage(chatId, {
				document: finalBuffer,
				mimetype: 'audio/mpeg',
				fileName,
				caption: `🎵 *${songTitle}*`
			}, { quoted: message });
		} else {
			await sock.sendMessage(chatId, {
				audio: finalBuffer,
				mimetype: finalMimetype,
				fileName,
				ptt: false
			}, { quoted: message });
		}

		// Cleanup: Delete temp files created during conversion
		try {
			const tempDir = path.join(__dirname, '../temp');
			if (fs.existsSync(tempDir)) {
				const files = fs.readdirSync(tempDir);
				const now = Date.now();
				files.forEach(file => {
					const filePath = path.join(tempDir, file);
					try {
						const stats = fs.statSync(filePath);
						// Delete temp files older than 10 seconds (conversion temp files)
						if (now - stats.mtimeMs > 10000) {
							// Check if it's a temp audio file (mp3, m4a, or numeric timestamp files from converter)
							if (file.endsWith('.mp3') || file.endsWith('.m4a') || /^\d+\.(mp3|m4a)$/.test(file)) {
								fs.unlinkSync(filePath);
							}
						}
					} catch (e) {
						// Ignore individual file errors
					}
				});
			}
		} catch (cleanupErr) {
			// Ignore cleanup errors
		}

    } catch (err) {
        console.error('Song command error:', err);
        
        // Provide more specific error messages
        let errorMessage = '❌ Could not download that song. Please try again in a moment.';
        if (needsCookies) {
            errorMessage = '❌ YouTube is blocking downloads from this server. The admin needs to add YouTube cookies in the panel (Bot Branding → YouTube cookies).';
        } else if (failReason === 'botCheck' || failReason === 'forbidden') {
            errorMessage = '❌ YouTube rejected the saved cookies (they expire). Admin: re-export cookies.txt and save it again in Bot Branding.';
        } else if (failReason === 'noFormats') {
            errorMessage = '❌ YouTube is not serving a downloadable stream for this track. Try another version of it or a different link.';
        } else if (failReason === 'unavailable') {
            errorMessage = '❌ That video is unavailable: private, removed, age-restricted or members-only.';
        } else if (err.response?.status === 451 || err.status === 451) {
            errorMessage = '❌ That track is not available from our side. Try another version of it.';
        } else if (err.message && /WhatsApp limit|64MB/i.test(err.message)) {
            errorMessage = '❌ That file is too large for WhatsApp (64MB limit). Try a shorter track.';
        } else if (err.message && err.message.includes('drawing')) {
            errorMessage = '❌ Could not download that song. Please try again in a moment.';
        } else if (err.message && err.message.includes('All download sources failed')) {
            errorMessage = '❌ Download failed — every source is down right now. Please try again shortly.';
        } else if (err.message && err.message.includes('yt-dlp is not installed')) {
            errorMessage = '❌ The downloader is missing on the server. Ask the admin to reinstall yt-dlp.';
        }
        
        await sock.sendMessage(chatId, { 
            text: errorMessage 
        }, { quoted: message });
    }
}

module.exports = songCommand;