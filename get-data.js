// Disable SSL certificate validation for Metabase corporate endpoint
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const METABASE_URL = "https://metabase.amiventuresinc.us";
const DB_NAME = "VV_live_Order";

const QUERIES = {
  stock_in: `
    select week(recieved_date), sum(wh.quantity) as received_qty
    from rma_warehouse_stock wh
    left join rma_status rs on wh.inventory_reason = rs.id
    left join tbl_warehouse_details wid on wid.warehouse_id = wh.warehouse_id
    where inventory_reason not in (97,93,96,90)
    and recieved_date >='2026-04-01'
    group by week(recieved_date)
    order by recieved_date desc;
  `,
  sales: `
    select week(o.order_date), sum(o.quantity) as sales_qty
    from orders o
    left join purchase_orders po on o.order_id = po.order_id
    where po.po_number like '%WARE-%'
    and o.order_date >='2026-04-01'
    and o.order_status != '7'
    group by week(o.order_date)
    order by o.order_date desc;
  `,
  transfers: `
    select week(label_creation_date), count(order_id)
    FROM rma_item_table rit
    INNER JOIN rma_shipping_memo rsm ON (rsm.rma_item_id = rit.id)
    INNER JOIN rma_tracking_details rtd ON (rtd.shipping_memo_id = rsm.id AND rtd.is_active = 1 AND return_type = 'transfer')
    where label_creation_date >='2026-04-01'
    group by week(label_creation_date);
  `,
  claims: `
    select left(rit.sku,4) as Vendor_Prefix, count(order_id), sum(wh.supplier_price)
    FROM rma_item_table rit
    left join rma_warehouse_stock wh on wh.rma_item_id = rit.id
    INNER JOIN rma_shipping_memo rsm ON (rsm.rma_item_id = rit.id)
    INNER JOIN rma_tracking_details rtd ON (rtd.shipping_memo_id = rsm.id AND rtd.is_active = 1 AND return_type = 'transfer')
    where label_creation_date >='2026-04-01'
    group by left(rit.sku,4)
    order by count(order_id) desc;
  `
};

function normalizeRows(dataPart) {
  if (!dataPart || !dataPart.rows || !dataPart.cols) return [];
  const colNames = dataPart.cols.map(c => c.name.toLowerCase());
  return dataPart.rows.map(row => {
    const record = {};
    row.forEach((val, i) => {
      const colName = colNames[i];
      let cleanKey = colName;

      // Standardize common variations of SQL column expressions to match expected frontend keys
      if (colName.includes('week(')) {
        cleanKey = 'week';
      } else if (colName === 'received_qty' || colName.includes('received')) {
        cleanKey = 'received_qty';
      } else if (colName === 'sales_qty' || colName.includes('sales')) {
        cleanKey = 'sales_qty';
      } else if (colName.includes('count(order_id)') || colName.includes('count(') || colName.includes('transfer')) {
        cleanKey = 'transfer_count';
      } else if (colName.includes('vendor_prefix') || colName.includes('left(')) {
        cleanKey = 'Vendor_Prefix';
      } else if (colName.includes('supplier_price') || colName.includes('claim_amount') || colName.includes('sum(')) {
        cleanKey = 'claim_amount';
      }

      record[cleanKey] = val;
    });
    return record;
  });
}

exports.handler = async function(event, context) {
  const email = process.env.METABASE_EMAIL;
  const password = process.env.METABASE_PASSWORD;

  if (!email || !password) {
    return {
      statusCode: 500,
      body: JSON.stringify({ error: "Metabase credentials are not configured in environment variables." })
    };
  }

  try {
    // Step 1: Session login
    const loginRes = await fetch(`${METABASE_URL}/api/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: email, password: password })
    });

    if (!loginRes.ok) {
      const errText = await loginRes.text();
      return {
        statusCode: loginRes.status,
        body: JSON.stringify({ error: "Metabase login failed", details: errText })
      };
    }

    const sessionData = await loginRes.json();
    const sessionId = sessionData.id;

    // Step 2: Fetch databases list to find DB_NAME
    const dbRes = await fetch(`${METABASE_URL}/api/database`, {
      headers: { "X-Metabase-Session": sessionId }
    });

    if (!dbRes.ok) {
      const errText = await dbRes.text();
      return {
        statusCode: dbRes.status,
        body: JSON.stringify({ error: "Failed to fetch databases list", details: errText })
      };
    }

    const dbList = await dbRes.json();
    let dbId = null;

    const list = Array.isArray(dbList) ? dbList : (dbList.data || dbList.databases || []);
    for (const db of list) {
      if (db.name === DB_NAME) {
        dbId = db.id;
        break;
      }
    }

    if (!dbId) {
      return {
        statusCode: 404,
        body: JSON.stringify({ error: `Database '${DB_NAME}' not found on Metabase.` })
      };
    }

    // Step 3: Run each of the 4 queries
    const results = {};
    for (const [key, sql] of Object.entries(QUERIES)) {
      const queryRes = await fetch(`${METABASE_URL}/api/dataset`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Metabase-Session": sessionId
        },
        body: JSON.stringify({
          database: dbId,
          type: "native",
          native: { query: sql }
        })
      });

      if (!queryRes.ok) {
        const errText = await queryRes.text();
        results[key] = { error: `Failed to run query`, details: errText };
        continue;
      }

      const queryData = await queryRes.json();
      results[key] = normalizeRows(queryData.data);
    }

    return {
      statusCode: 200,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type"
      },
      body: JSON.stringify(results)
    };

  } catch (error) {
    return {
      statusCode: 500,
      body: JSON.stringify({ error: "Internal serverless function error", message: error.message })
    };
  }
};
