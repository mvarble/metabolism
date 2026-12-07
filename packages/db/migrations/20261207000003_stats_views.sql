-- migrate:up

-- Nutrient amount of every logged item (SPEC §7.2, §10.5). `amount` is NULL when the
-- food has the nutrient only on a basis the item can't reach (no density); a missing
-- row means the food doesn't report the nutrient at all. Both count as "unknown".
CREATE VIEW v_meal_item_nutrient AS
SELECT m.user_id,
       m.local_date,
       m.id   AS meal_id,
       mi.id  AS meal_item_id,
       mi.food_id,
       fn.nutrient_id,
       CASE
         WHEN fn.per_100g  IS NOT NULL AND mi.mass_g    IS NOT NULL THEN fn.per_100g  * mi.mass_g    / 100
         WHEN fn.per_100ml IS NOT NULL AND mi.volume_ml IS NOT NULL THEN fn.per_100ml * mi.volume_ml / 100
       END AS amount
FROM meal m
JOIN meal_item mi ON mi.meal_id = m.id
JOIN food_nutrient fn ON fn.food_id = mi.food_id
WHERE m.deleted_at IS NULL;

-- migrate:down
DROP VIEW IF EXISTS v_meal_item_nutrient;
