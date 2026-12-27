import type { UserFont } from '../types/kioku'
import { getDriveStatus } from './driveBackup'
import {
  ACCEPTED_FONT_EXTENSIONS,
  buildFontFaceCss,
  deriveDefaultFamilyName,
  evictDriveFontBuffer,
  getFontFormat,
  getFontMeta,
  loadDriveFontBuffers,
  rewriteRelativeFontUrls,
  sanitizeFontFileName,
} from './fontCss'
import { deleteMediaFile, uploadMediaFile } from './mediaStore'
import { supabase } from './supabase'

export {
  ACCEPTED_FONT_EXTENSIONS,
  buildFontFaceCss,
  deriveDefaultFamilyName,
  getFontFormat,
  getFontMeta,
  loadDriveFontBuffers,
  rewriteRelativeFontUrls,
  sanitizeFontFileName,
}

const FONT_BUCKET = 'fonts'
const USER_FONT_COLUMNS =
  'id, user_id, family_name, file_name, storage_path, drive_file_id, created_at'

export function getFontPublicUrl(storagePath: string): string {
  const { data } = supabase.storage.from(FONT_BUCKET).getPublicUrl(storagePath)
  return data.publicUrl
}

function normalizeUserFont(row: Record<string, unknown>): UserFont {
  const storagePath =
    typeof row.storage_path === 'string' && row.storage_path.trim().length > 0
      ? row.storage_path
      : null
  const driveFileId =
    typeof row.drive_file_id === 'string' && row.drive_file_id.trim().length > 0
      ? row.drive_file_id
      : null
  const fileName = String(row.file_name)

  return {
    id: String(row.id),
    user_id: String(row.user_id),
    family_name: String(row.family_name),
    file_name: fileName,
    storage_path: storagePath,
    drive_file_id: driveFileId,
    public_url: storagePath ? getFontPublicUrl(storagePath) : null,
    format: getFontFormat(fileName || storagePath || ''),
    created_at: typeof row.created_at === 'string' ? row.created_at : '',
  }
}

export async function listUserFonts(userId: string): Promise<UserFont[]> {
  const { data, error } = await supabase
    .from('user_fonts')
    .select(USER_FONT_COLUMNS)
    .eq('user_id', userId)
    .order('created_at', { ascending: true })

  if (error) {
    throw new Error(error.message)
  }

  return (data ?? []).map((row) => normalizeUserFont(row as Record<string, unknown>))
}

export async function uploadUserFont(
  userId: string,
  file: File,
  customFamilyName?: string,
): Promise<UserFont> {
  const meta = getFontMeta(file.name)
  if (!meta) {
    throw new Error(
      'Unsupported font format. Please upload a .ttf, .otf, .woff, or .woff2 file.',
    )
  }

  const safeFileName = sanitizeFontFileName(file.name)
  const familyName = (
    customFamilyName?.trim() || deriveDefaultFamilyName(safeFileName)
  ).trim()

  // Check if Google Drive is connected; if so, store new fonts in Kioku/Media/
  const driveStatus = await getDriveStatus().catch(() => null)
  if (driveStatus?.connected) {
    const normalizedFile =
      file.name === safeFileName && file.type === meta.contentType
        ? file
        : new File([file], safeFileName, { type: meta.contentType })

    const uploadedMedia = await uploadMediaFile(userId, normalizedFile, 'font')

    const { data: existingRow, error: existingError } = await supabase
      .from('user_fonts')
      .select('id')
      .eq('user_id', userId)
      .eq('drive_file_id', uploadedMedia.drive_file_id)
      .maybeSingle()

    if (existingError) {
      throw new Error(existingError.message)
    }

    if (existingRow) {
      const { data: updatedRow, error: updateError } = await supabase
        .from('user_fonts')
        .update({
          family_name: familyName,
          file_name: uploadedMedia.filename,
          storage_path: null,
        })
        .eq('user_id', userId)
        .eq('id', String(existingRow.id))
        .select(USER_FONT_COLUMNS)
        .single()

      if (updateError || !updatedRow) {
        throw new Error(updateError?.message ?? 'Failed to update font metadata.')
      }

      return normalizeUserFont(updatedRow as Record<string, unknown>)
    }

    const { data: insertedRow, error: insertError } = await supabase
      .from('user_fonts')
      .insert({
        user_id: userId,
        family_name: familyName,
        file_name: uploadedMedia.filename,
        storage_path: null,
        drive_file_id: uploadedMedia.drive_file_id,
      })
      .select(USER_FONT_COLUMNS)
      .single()

    if (insertError || !insertedRow) {
      throw new Error(insertError?.message ?? 'Failed to save font metadata.')
    }

    return normalizeUserFont(insertedRow as Record<string, unknown>)
  }

  // Fallback: Supabase Storage upload when Google Drive is not connected
  const storagePath = `${userId}/${safeFileName}`

  const { error: uploadError } = await supabase.storage
    .from(FONT_BUCKET)
    .upload(storagePath, file, {
      upsert: true,
      cacheControl: '31536000',
      contentType: meta.contentType,
    })

  if (uploadError) {
    throw new Error(uploadError.message)
  }

  const { data: existingRow, error: existingError } = await supabase
    .from('user_fonts')
    .select('id')
    .eq('user_id', userId)
    .eq('storage_path', storagePath)
    .maybeSingle()

  if (existingError) {
    throw new Error(existingError.message)
  }

  if (existingRow) {
    const { data: updatedRow, error: updateError } = await supabase
      .from('user_fonts')
      .update({
        family_name: familyName,
        file_name: safeFileName,
      })
      .eq('user_id', userId)
      .eq('id', String(existingRow.id))
      .select(USER_FONT_COLUMNS)
      .single()

    if (updateError || !updatedRow) {
      throw new Error(updateError?.message ?? 'Failed to update font metadata.')
    }

    return normalizeUserFont(updatedRow as Record<string, unknown>)
  }

  const { data: insertedRow, error: insertError } = await supabase
    .from('user_fonts')
    .insert({
      user_id: userId,
      family_name: familyName,
      file_name: safeFileName,
      storage_path: storagePath,
      drive_file_id: null,
    })
    .select(USER_FONT_COLUMNS)
    .single()

  if (insertError || !insertedRow) {
    throw new Error(insertError?.message ?? 'Failed to save font metadata.')
  }

  return normalizeUserFont(insertedRow as Record<string, unknown>)
}

export async function updateUserFontFamily(
  userId: string,
  fontId: string,
  familyName: string,
): Promise<UserFont> {
  const trimmed = familyName.trim()
  if (!trimmed) {
    throw new Error('Font family name cannot be empty.')
  }

  const { data, error } = await supabase
    .from('user_fonts')
    .update({ family_name: trimmed })
    .eq('user_id', userId)
    .eq('id', fontId)
    .select(USER_FONT_COLUMNS)
    .single()

  if (error || !data) {
    throw new Error(error?.message ?? 'Failed to rename font family.')
  }

  return normalizeUserFont(data as Record<string, unknown>)
}

export async function deleteUserFont(
  userId: string,
  font: Pick<UserFont, 'id' | 'storage_path' | 'drive_file_id'>,
): Promise<void> {
  if (font.drive_file_id) {
    evictDriveFontBuffer(font.drive_file_id)
    try {
      await deleteMediaFile(userId, { driveFileId: font.drive_file_id })
    } catch {
      // Best-effort Drive media cleanup; still delete the user_fonts row.
    }
  } else if (font.storage_path) {
    const { error: storageError } = await supabase.storage
      .from(FONT_BUCKET)
      .remove([font.storage_path])

    if (storageError) {
      throw new Error(storageError.message)
    }
  }

  const { error: dbError } = await supabase
    .from('user_fonts')
    .delete()
    .eq('user_id', userId)
    .eq('id', font.id)

  if (dbError) {
    throw new Error(dbError.message)
  }
}
