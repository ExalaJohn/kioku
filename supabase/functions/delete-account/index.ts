import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function jsonResponse(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json',
    },
  })
}

async function deleteAllUserFontFiles(
  admin: ReturnType<typeof createClient>,
  userId: string,
): Promise<string | null> {
  const queue: string[] = [userId]

  while (queue.length > 0) {
    const prefix = queue.shift()!

    while (true) {
      const { data: entries, error: listError } = await admin.storage
        .from('fonts')
        .list(prefix, { limit: 100 })

      if (listError) {
        return `Failed listing storage files under fonts/${prefix}: ${listError.message}`
      }

      if (!entries || entries.length === 0) {
        break
      }

      const filePaths: string[] = []
      for (const entry of entries) {
        const fullPath = `${prefix}/${entry.name}`
        // Folders in Supabase Storage list results have null `id`
        if (entry.id === null) {
          queue.push(fullPath)
        } else {
          filePaths.push(fullPath)
        }
      }

      if (filePaths.length === 0) {
        break
      }

      const { error: removeError } = await admin.storage
        .from('fonts')
        .remove(filePaths)

      if (removeError) {
        return `Failed deleting storage files under fonts/${prefix}: ${removeError.message}`
      }

      if (entries.length < 100) {
        break
      }
    }
  }

  return null
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: CORS_HEADERS })
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed.' }, 405)
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ error: 'Server configuration missing.' }, 500)
  }

  const authHeader = req.headers.get('Authorization')
  const token = authHeader?.replace(/^Bearer\s+/i, '').trim()
  if (!token) {
    return jsonResponse({ error: 'Missing Authorization token.' }, 401)
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  })

  // 1. Validate caller JWT via admin.auth.getUser(token)
  const {
    data: { user },
    error: authError,
  } = await admin.auth.getUser(token)

  if (authError || !user) {
    return jsonResponse(
      { error: authError?.message ?? 'Invalid or expired session.' },
      401,
    )
  }

  const userId = user.id

  // 2. Loop-list and delete ALL files under fonts/${user.id} until empty
  const storageErr = await deleteAllUserFontFiles(admin, userId)
  if (storageErr) {
    return jsonResponse({ error: storageErr }, 500)
  }

  // 3. Delete ALL user rows strictly in order:
  //    revlog -> cards -> notes -> deck_daily_overrides -> decks -> deck_presets ->
  //    note_types -> user_fonts -> user_media -> user_drive_tokens -> user_settings
  //    (Drive backup and media files in Google Drive are intentionally left untouched.)
  const orderedTables = [
    'revlog',
    'cards',
    'notes',
    'deck_daily_overrides',
    'decks',
    'deck_presets',
    'note_types',
    'user_fonts',
    'user_media',
    'user_drive_tokens',
    'user_settings',
  ] as const

  for (const table of orderedTables) {
    const { error } = await admin.from(table).delete().eq('user_id', userId)
    if (error) {
      return jsonResponse(
        { error: `Failed deleting rows from ${table}: ${error.message}` },
        500,
      )
    }
  }

  // 4. Delete the Supabase Auth user and verify no error
  const { error: deleteUserError } = await admin.auth.admin.deleteUser(userId)
  if (deleteUserError) {
    return jsonResponse(
      { error: `Failed deleting auth user: ${deleteUserError.message}` },
      500,
    )
  }

  return jsonResponse({ deleted: true }, 200)
})
