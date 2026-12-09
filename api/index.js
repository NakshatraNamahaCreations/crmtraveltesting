// Vercel serverless entry: every request is rewritten here (see vercel.json).
// The Mongo connection is opened once per warm instance and reused.
import mongoose from 'mongoose';
import app from '../src/app.js';
import { connectDB } from '../src/config/db.js';

let connecting = null;

export default async function handler(req, res) {
  if (mongoose.connection.readyState !== 1) {
    connecting = connecting || connectDB().catch((err) => {
      connecting = null;
      throw err;
    });
    try {
      await connecting;
    } catch (err) {
      return res.status(500).json({ success: false, message: 'Database connection failed' });
    }
  }
  return app(req, res);
}
